import { eq, and } from "drizzle-orm";
import { BadRequestError, InternalServerError, NotFoundError } from "http-errors-enhanced";
import { db } from "../../db/db";
import {
	notificationDestinationsTable,
	backupScheduleNotificationsTable,
	type NotificationDestination,
} from "../../db/schema";
import { logger, sanitizeSensitiveData } from "@zerobyte/core/node";
import { sendNotification } from "../../utils/shoutrrr";
import { formatDuration } from "~/lib/datetime";
import { buildShoutrrrUrl } from "./builders";
import { notificationConfigSchema, type NotificationConfig, type NotificationEvent } from "~/schemas/notifications";
import type { ResticBackupRunSummaryDto } from "@zerobyte/core/restic";
import { toMessage } from "../../utils/errors";
import { config as serverConfig } from "~/server/core/config";
import { getOrganizationId } from "~/server/core/request-context";
import { formatBytes } from "~/utils/format-bytes";
import {
	decryptNotificationConfig,
	encryptNotificationConfig,
	prepareNotificationConfigUpdate,
} from "./notification-config-secrets";
import { serverEvents } from "~/server/core/events";
import { assertNotificationTargetAllowed } from "./utils/notification-target-policy";
import { normalizeRequiredName } from "~/server/utils/names";
import { presentNotificationDestination } from "./notification-presentation";

const MAX_DELIVERY_ERROR_LENGTH = 2048;

const formatDeliveryError = (error?: string) => {
	return sanitizeSensitiveData(error ?? "Unknown error").slice(0, MAX_DELIVERY_ERROR_LENGTH);
};

const listDestinations = async () => {
	const organizationId = getOrganizationId();
	const destinations = await db.query.notificationDestinationsTable.findMany({
		where: { organizationId },
		orderBy: { name: "asc" },
	});
	return destinations.map(presentNotificationDestination);
};

const findDestination = async (id: number) => {
	const organizationId = getOrganizationId();
	const destination = await db.query.notificationDestinationsTable.findFirst({
		where: { AND: [{ id }, { organizationId }] },
	});

	if (!destination) {
		throw new NotFoundError("Notification destination not found");
	}

	return destination;
};

const getDestination = async (id: number) => {
	return presentNotificationDestination(await findDestination(id));
};

const createDestination = async (name: string, config: NotificationConfig) => {
	const organizationId = getOrganizationId();
	const normalizedName = normalizeRequiredName(name);

	if (normalizedName === null) {
		throw new BadRequestError("Name cannot be empty");
	}

	assertNotificationTargetAllowed(config, serverConfig.webhookAllowedOrigins);

	const encryptedConfig = await encryptNotificationConfig(config);

	const [created] = await db
		.insert(notificationDestinationsTable)
		.values({
			name: normalizedName,
			type: config.type,
			config: encryptedConfig,
			organizationId,
		})
		.returning();

	if (!created) {
		throw new InternalServerError("Failed to create notification destination");
	}

	return presentNotificationDestination(created);
};

const updateDestination = async (
	id: number,
	updates: { name?: string; enabled?: boolean; config?: NotificationConfig },
) => {
	const organizationId = getOrganizationId();
	const existing = await findDestination(id);

	if (!existing) {
		throw new NotFoundError("Notification destination not found");
	}

	const updateData: Partial<NotificationDestination> = {
		updatedAt: Date.now(),
	};

	if (updates.name !== undefined) {
		const normalizedName = normalizeRequiredName(updates.name);
		if (normalizedName === null) {
			throw new BadRequestError("Name cannot be empty");
		}
		updateData.name = normalizedName;
	}

	if (updates.enabled !== undefined) {
		updateData.enabled = updates.enabled;
	}

	if (updates.config !== undefined) {
		const newConfigResult = notificationConfigSchema.safeParse(updates.config);
		if (!newConfigResult.success) {
			throw new BadRequestError("Invalid notification configuration");
		}
		const preparedConfig = await prepareNotificationConfigUpdate(existing.config, newConfigResult.data);

		if (preparedConfig.changed) {
			const newConfig = preparedConfig.config;
			const resolvedConfig = await decryptNotificationConfig(newConfig);
			assertNotificationTargetAllowed(resolvedConfig, serverConfig.webhookAllowedOrigins);

			updateData.config = newConfig;
			updateData.type = newConfig.type;
		}
	}

	const [updated] = await db
		.update(notificationDestinationsTable)
		.set(updateData)
		.where(
			and(
				eq(notificationDestinationsTable.id, id),
				eq(notificationDestinationsTable.organizationId, organizationId),
			),
		)
		.returning();

	if (!updated) {
		throw new InternalServerError("Failed to update notification destination");
	}

	return presentNotificationDestination(updated);
};

const deleteDestination = async (id: number) => {
	const organizationId = getOrganizationId();
	await findDestination(id);
	await db
		.delete(notificationDestinationsTable)
		.where(
			and(
				eq(notificationDestinationsTable.id, id),
				eq(notificationDestinationsTable.organizationId, organizationId),
			),
		);
};

const updateDeliveryStatus = async (destinationId: number, result: { success: boolean; error?: string }) => {
	const [updated] = await db
		.update(notificationDestinationsTable)
		.set({
			status: result.success ? "healthy" : "error",
			lastChecked: Date.now(),
			lastError: result.success ? null : formatDeliveryError(result.error),
			updatedAt: Date.now(),
		})
		.where(eq(notificationDestinationsTable.id, destinationId))
		.returning();

	if (updated) {
		serverEvents.emit("notification:updated", {
			organizationId: updated.organizationId,
			notificationId: updated.id,
			notificationName: updated.name,
			status: updated.status,
		});
	}
};

const testDestination = async (id: number) => {
	const destination = await findDestination(id);
	let result: Awaited<ReturnType<typeof sendNotification>>;

	try {
		const decryptedConfig = await decryptNotificationConfig(destination.config);
		assertNotificationTargetAllowed(decryptedConfig, serverConfig.webhookAllowedOrigins);

		const shoutrrrUrl = buildShoutrrrUrl(decryptedConfig);

		logger.debug("Testing notification with Shoutrrr URL:", shoutrrrUrl);

		result = await sendNotification({
			shoutrrrUrl,
			title: "Zerobyte Test Notification",
			body: `This is a test notification from Zerobyte for destination: ${destination.name}`,
		});
	} catch (error) {
		await updateDeliveryStatus(destination.id, { success: false, error: toMessage(error) });
		throw error;
	}

	await updateDeliveryStatus(destination.id, result);

	if (!result.success) {
		throw new InternalServerError(`Failed to send test notification: ${result.error}`);
	}

	return { success: true };
};

const readAssignments = (database: Pick<typeof db, "query">, scheduleId: number) =>
	database.query.backupScheduleNotificationsTable
		.findMany({ where: { scheduleId }, with: { destination: true } })
		.sync();

const getScheduleNotifications = async (scheduleId: number) => {
	const organizationId = getOrganizationId();
	const schedule = await db.query.backupSchedulesTable.findFirst({
		where: { AND: [{ id: scheduleId }, { organizationId }] },
	});

	if (!schedule) {
		throw new NotFoundError("Backup schedule not found");
	}

	return presentAssignments(organizationId, readAssignments(db, scheduleId));
};

const presentAssignments = (organizationId: string, assignments: ReturnType<typeof readAssignments>) => {
	const authorizedAssignments = assignments.filter((a) => a.destination.organizationId === organizationId);

	return authorizedAssignments.map((assignment) => ({
		...assignment,
		destination: presentNotificationDestination(assignment.destination),
	}));
};

const updateScheduleNotifications = async (
	scheduleId: number,
	assignments: Array<{
		destinationId: number;
		notifyOnStart: boolean;
		notifyOnSuccess: boolean;
		notifyOnWarning: boolean;
		notifyOnFailure: boolean;
	}>,
) => {
	const organizationId = getOrganizationId();
	const schedule = await db.query.backupSchedulesTable.findFirst({
		where: { AND: [{ id: scheduleId }, { organizationId }] },
	});

	if (!schedule) {
		throw new NotFoundError("Backup schedule not found");
	}

	const destinationIds = assignments.map((assignment) => assignment.destinationId);
	if (new Set(destinationIds).size !== destinationIds.length) {
		throw new BadRequestError("Duplicate notification destination");
	}
	if (destinationIds.length > 0) {
		const destinations = await db.query.notificationDestinationsTable.findMany({
			where: {
				AND: [{ id: { in: destinationIds } }, { organizationId }],
			},
		});

		if (destinations.length !== destinationIds.length) {
			throw new NotFoundError("One or more notification destinations were not found");
		}
	}

	const saved = db.transaction((tx) => {
		tx.delete(backupScheduleNotificationsTable)
			.where(eq(backupScheduleNotificationsTable.scheduleId, scheduleId))
			.run();
		if (assignments.length) {
			tx.insert(backupScheduleNotificationsTable)
				.values(assignments.map((assignment) => ({ scheduleId, ...assignment })))
				.run();
		}
		return readAssignments(tx, scheduleId);
	});

	return presentAssignments(organizationId, saved);
};

const formatBytesText = (bytes: number) => {
	const { text, unit } = formatBytes(bytes, {
		base: 1024,
		locale: "en-US",
		fallback: "-",
	});

	return unit ? `${text} ${unit}` : text;
};

const buildBackupNotificationLines = (summary?: ResticBackupRunSummaryDto) => {
	if (!summary) return [];

	const safeNumber = (value: number | undefined) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
	const safeCountText = (value: number | undefined) => safeNumber(value).toLocaleString();
	const safeBytesText = (value: number | undefined) => formatBytesText(safeNumber(value));
	const safeDurationText = (value: number | undefined) =>
		typeof value === "number" && Number.isFinite(value) ? formatDuration(Math.round(value)) : "N/A";

	const hasDetailedStats = summary.files_new || summary.files_changed || summary.dirs_new || summary.data_blobs;

	if (!hasDetailedStats) {
		const lines: (string | null)[] = [];

		if (summary.total_duration) {
			lines.push(`Duration: ${Math.round(summary.total_duration)}s`);
		}
		if (summary.total_files_processed !== undefined) {
			lines.push(`Files: ${summary.total_files_processed.toLocaleString()}`);
		}
		if (summary.total_bytes_processed !== undefined) {
			lines.push(`Size: ${safeBytesText(summary.total_bytes_processed)}`);
		}
		if (summary.snapshot_id) {
			lines.push(`Snapshot: ${summary.snapshot_id}`);
		}

		return lines.filter((line): line is string => Boolean(line));
	}

	const snapshotText = summary.snapshot_id ?? "N/A";

	const lines = [
		"Overview:",
		`- Data added: ${safeBytesText(summary.data_added)}`,
		summary.data_added_packed !== undefined ? `- Data stored: ${safeBytesText(summary.data_added_packed)}` : null,
		`- Total files processed: ${safeCountText(summary.total_files_processed)}`,
		`- Total bytes processed: ${safeBytesText(summary.total_bytes_processed)}`,
		"Backup Statistics:",
		`- Files new: ${safeCountText(summary.files_new)}`,
		`- Files changed: ${safeCountText(summary.files_changed)}`,
		`- Files unmodified: ${safeCountText(summary.files_unmodified)}`,
		`- Dirs new: ${safeCountText(summary.dirs_new)}`,
		`- Dirs changed: ${safeCountText(summary.dirs_changed)}`,
		`- Dirs unmodified: ${safeCountText(summary.dirs_unmodified)}`,
		`- Data blobs: ${safeCountText(summary.data_blobs)}`,
		`- Tree blobs: ${safeCountText(summary.tree_blobs)}`,
		`- Total duration: ${safeDurationText(summary.total_duration)}`,
		`- Snapshot: ${snapshotText}`,
	];

	return lines.filter(Boolean);
};

const sendScheduleNotification = async (
	scheduleId: number,
	event: NotificationEvent,
	buildMessage: () => { title: string; body: string },
	operation: "backup" | "mirror sync",
) => {
	try {
		const organizationId = getOrganizationId();

		const assignments = await db.query.backupScheduleNotificationsTable.findMany({
			where: { scheduleId },
			with: {
				destination: true,
			},
		});

		const relevantAssignments = assignments.filter((assignment) => {
			if (assignment.destination.organizationId !== organizationId) return false;
			if (!assignment.destination.enabled) return false;

			switch (event) {
				case "start":
					return assignment.notifyOnStart;
				case "success":
					return assignment.notifyOnSuccess;
				case "warning":
					return assignment.notifyOnWarning;
				case "failure":
					return assignment.notifyOnFailure;
				default:
					return false;
			}
		});

		if (!relevantAssignments.length) {
			logger.debug(`No notification destinations configured for ${operation} ${scheduleId} event ${event}`);
			return;
		}

		const { title, body } = buildMessage();

		for (const assignment of relevantAssignments) {
			try {
				const decryptedConfig = await decryptNotificationConfig(assignment.destination.config);
				assertNotificationTargetAllowed(decryptedConfig, serverConfig.webhookAllowedOrigins);
				const shoutrrrUrl = buildShoutrrrUrl(decryptedConfig);

				const result = await sendNotification({ shoutrrrUrl, title, body });
				await updateDeliveryStatus(assignment.destination.id, result);

				if (result.success) {
					logger.info(
						`Notification sent successfully to ${assignment.destination.name} for ${operation} ${scheduleId} event ${event}`,
					);
				} else {
					logger.error(
						`Failed to send notification to ${assignment.destination.name} for ${operation} ${scheduleId}: ${result.error}`,
					);
				}
			} catch (error) {
				await updateDeliveryStatus(assignment.destination.id, { success: false, error: toMessage(error) });
				logger.error(
					`Error sending notification to ${assignment.destination.name} for ${operation} ${scheduleId}: ${toMessage(error)}`,
				);
			}
		}
	} catch (error) {
		logger.error(`Error processing ${operation} notifications for schedule ${scheduleId}: ${toMessage(error)}`);
	}
};

const sendBackupNotification = async (
	scheduleId: number,
	event: NotificationEvent,
	context: {
		volumeName: string;
		repositoryName: string;
		scheduleName?: string;
		error?: string;
		summary?: ResticBackupRunSummaryDto;
	},
) => {
	return sendScheduleNotification(scheduleId, event, () => buildNotificationMessage(event, context), "backup");
};

const sendMirrorSyncFailureNotification = async (
	scheduleId: number,
	context: {
		scheduleName: string;
		sourceRepositoryName: string;
		mirrorRepositoryName: string;
		error: string;
	},
) => {
	return sendScheduleNotification(
		scheduleId,
		"failure",
		() => ({
			title: `Zerobyte ${context.scheduleName} mirror sync failed`,
			body: [
				`Schedule: ${context.scheduleName}`,
				`Source repository: ${context.sourceRepositoryName}`,
				`Mirror repository: ${context.mirrorRepositoryName}`,
				`Error: ${context.error}`,
			].join("\n"),
		}),
		"mirror sync",
	);
};

function buildNotificationMessage(
	event: NotificationEvent,
	context: {
		volumeName: string;
		repositoryName: string;
		scheduleName?: string;
		error?: string;
		summary?: ResticBackupRunSummaryDto;
	},
) {
	const backupName = context.scheduleName ?? "backup";
	const notificationLines = buildBackupNotificationLines(context.summary);

	switch (event) {
		case "start":
			return {
				title: `Zerobyte ${backupName} started`,
				body: [
					`Volume: ${context.volumeName}`,
					`Repository: ${context.repositoryName}`,
					context.scheduleName ? `Schedule: ${context.scheduleName}` : null,
				]
					.filter(Boolean)
					.join("\n"),
			};

		case "success": {
			const bodyLines = [
				`Volume: ${context.volumeName}`,
				`Repository: ${context.repositoryName}`,
				context.scheduleName ? `Schedule: ${context.scheduleName}` : null,
				...notificationLines,
			];

			return {
				title: `Zerobyte ${backupName} completed successfully`,
				body: bodyLines.filter(Boolean).join("\n"),
			};
		}

		case "warning": {
			const bodyLines = [
				`Volume: ${context.volumeName}`,
				`Repository: ${context.repositoryName}`,
				context.scheduleName ? `Schedule: ${context.scheduleName}` : null,
				context.error ? `Warning: ${context.error}` : null,
				...notificationLines,
			];

			return {
				title: `Zerobyte ${backupName} completed with warnings`,
				body: bodyLines.filter(Boolean).join("\n"),
			};
		}

		case "failure":
			return {
				title: `Zerobyte ${backupName} failed`,
				body: [
					`Volume: ${context.volumeName}`,
					`Repository: ${context.repositoryName}`,
					context.scheduleName ? `Schedule: ${context.scheduleName}` : null,
					context.error ? `Error: ${context.error}` : null,
				]
					.filter(Boolean)
					.join("\n"),
			};

		default:
			return {
				title: `Zerobyte ${backupName} notification`,
				body: [
					`Volume: ${context.volumeName}`,
					`Repository: ${context.repositoryName}`,
					context.scheduleName ? `Schedule: ${context.scheduleName}` : null,
				]
					.filter(Boolean)
					.join("\n"),
			};
	}
}

export const notificationsService = {
	listDestinations,
	getDestination,
	createDestination,
	updateDestination,
	deleteDestination,
	testDestination,
	getScheduleNotifications,
	updateScheduleNotifications,
	sendBackupNotification,
	sendMirrorSyncFailureNotification,
};
