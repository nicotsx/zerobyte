import { replaceRepositoryAccess } from "~/server/db/repository-access";
import { and, eq, gt, inArray, ne } from "drizzle-orm";
import { ConflictError } from "http-errors-enhanced";
import { repoMutex } from "~/server/core/repository-mutex";
import { db } from "~/server/db/db";
import {
	agentsTable,
	backupScheduleMirrorsTable,
	backupScheduleNotificationsTable,
	backupSchedulesTable,
	notificationDestinationsTable,
	organization,
	organizationSecretsTable,
	repositoriesTable,
	repositoryLocksTable,
	repositoryLockWaitersTable,
	tasksTable,
	usersTable,
	volumesTable,
} from "~/server/db/schema";
import { LOCAL_AGENT_ID } from "~/server/modules/agents/constants";
import { calculateNextRun } from "~/server/modules/backups/backup.helpers";
import { bandwidthFields } from "~/server/modules/repositories/repository-bandwidth-fields";
import { asShortId } from "~/server/utils/branded";
import { generateShortId } from "~/server/utils/id";
import { activeTaskStatuses } from "~/schemas/tasks";
import { hasActiveVolumeOperations } from "~/server/modules/volumes/volume-activity";
import type { PreparedImport } from "./prepare-import";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

const getRequiredId = <T>(ids: Map<string, T>, ref: string, label: string) => {
	const id = ids.get(ref);

	if (id === undefined) {
		throw new Error(`Imported ${label} ${ref} not found`);
	}

	return id;
};

const assertAllowed = (tx: Transaction, organizationId: string, userId: string, replaceExisting: boolean) => {
	const user = tx.query.usersTable
		.findFirst({ where: { id: userId }, columns: { hasDownloadedResticPassword: true } })
		.sync();

	if (!user) {
		throw new Error("User not found");
	}
	if (replaceExisting) {
		assertReplacementIdle(tx, organizationId);
		return;
	}

	if (user.hasDownloadedResticPassword) {
		throw new ConflictError("Configuration import is only available during onboarding");
	}

	const existingConfig = [
		tx.query.repositoriesTable.findFirst({ where: { organizationId }, columns: { id: true } }).sync(),
		tx.query.volumesTable.findFirst({ where: { organizationId }, columns: { id: true } }).sync(),
		tx.query.backupSchedulesTable.findFirst({ where: { organizationId }, columns: { id: true } }).sync(),
		tx.query.notificationDestinationsTable.findFirst({ where: { organizationId }, columns: { id: true } }).sync(),
	];

	if (existingConfig.some(Boolean)) {
		throw new ConflictError("Organization already contains configuration");
	}
};

const organizationRepositoryIds = (tx: Transaction, organizationId: string) =>
	tx
		.select({ id: repositoriesTable.id })
		.from(repositoriesTable)
		.where(eq(repositoriesTable.organizationId, organizationId));

const assertReplacementIdle = (tx: Transaction, organizationId: string) => {
	const activeTask = tx
		.select({ id: tasksTable.id })
		.from(tasksTable)
		.where(and(eq(tasksTable.organizationId, organizationId), inArray(tasksTable.status, activeTaskStatuses)))
		.get();

	const repositoryIds = organizationRepositoryIds(tx, organizationId);

	const now = Date.now();
	const activeLock = tx
		.select({ id: repositoryLocksTable.id })
		.from(repositoryLocksTable)
		.where(and(inArray(repositoryLocksTable.repositoryId, repositoryIds), repoMutex.activeLockCondition(now)))
		.get();
	const activeWaiter = tx
		.select({ id: repositoryLockWaitersTable.id })
		.from(repositoryLockWaitersTable)
		.where(
			and(
				inArray(repositoryLockWaitersTable.repositoryId, repositoryIds),
				gt(repositoryLockWaitersTable.expiresAt, now),
			),
		)
		.get();

	if (activeTask || activeLock || activeWaiter || hasActiveVolumeOperations(organizationId)) {
		throw new ConflictError("Stop active tasks and repository or volume operations before replacing configuration");
	}

	const attachedVolume = tx
		.select({ id: volumesTable.id })
		.from(volumesTable)
		.where(
			and(
				eq(volumesTable.organizationId, organizationId),
				eq(volumesTable.sourceKind, "managed"),
				ne(volumesTable.type, "directory"),
				ne(volumesTable.status, "unmounted"),
			),
		)
		.get();

	if (attachedVolume) {
		throw new ConflictError(
			"Unmount all network volumes before replacing configuration. Retry unmounting volumes with errors until they are unmounted.",
		);
	}
};

export const assertImportAllowed = (organizationId: string, userId: string, replaceExisting = false) => {
	db.transaction((tx) => assertAllowed(tx, organizationId, userId, replaceExisting));
};

const eraseConfiguration = (tx: Transaction, organizationId: string) => {
	const repositoryIds = organizationRepositoryIds(tx, organizationId);

	tx.delete(repositoryLocksTable).where(inArray(repositoryLocksTable.repositoryId, repositoryIds)).run();
	tx.delete(repositoryLockWaitersTable).where(inArray(repositoryLockWaitersTable.repositoryId, repositoryIds)).run();
	tx.delete(tasksTable).where(eq(tasksTable.organizationId, organizationId)).run();
	tx.delete(backupSchedulesTable).where(eq(backupSchedulesTable.organizationId, organizationId)).run();
	tx.delete(notificationDestinationsTable)
		.where(eq(notificationDestinationsTable.organizationId, organizationId))
		.run();
	tx.delete(volumesTable).where(eq(volumesTable.organizationId, organizationId)).run();
	tx.delete(repositoriesTable).where(eq(repositoriesTable.organizationId, organizationId)).run();

	return tx
		.delete(agentsTable)
		.where(and(eq(agentsTable.organizationId, organizationId), eq(agentsTable.kind, "remote")))
		.returning({ id: agentsTable.id })
		.all();
};

const importRepositories = (
	tx: Transaction,
	organizationId: string,
	repositories: PreparedImport["repositories"],
	machineIds: Map<string, string>,
) => {
	const ids = new Map<string, string>();

	for (const repository of repositories) {
		const id = Bun.randomUUIDv7();
		const bandwidth = bandwidthFields(repository.config);
		tx.insert(repositoriesTable)
			.values({
				id,
				shortId: generateShortId(),
				name: repository.name,
				type: repository.config.backend,
				config: repository.config,
				compressionMode: repository.compressionMode,
				status: "unknown",
				autoCheckEnabled: repository.autoCheckEnabled,
				...bandwidth,
				organizationId,
				agentId:
					repository.config.backend === "local" && repository.allowedMachineRefs[0] != null
						? getRequiredId(machineIds, repository.allowedMachineRefs[0], "machine")
						: LOCAL_AGENT_ID,
			})
			.run();
		replaceRepositoryAccess(
			tx,
			{ id, type: repository.config.backend },
			repository.allowedMachineRefs.map((ref) =>
				ref === null ? LOCAL_AGENT_ID : getRequiredId(machineIds, ref, "machine"),
			),
		);
		ids.set(repository.ref, id);
	}

	return ids;
};

const importMachines = (tx: Transaction, organizationId: string, machines: PreparedImport["machines"]) => {
	const ids = new Map<string, string>();

	for (const machine of machines) {
		const id = Bun.randomUUIDv7();

		tx.insert(agentsTable)
			.values({
				id,
				organizationId,
				name: machine.name,
				kind: "remote",
				status: "offline",
				capabilities: {},
				credentialHash: null,
				enrollmentExpiresAt: null,
				credentialVersion: 0,
				revokedAt: Date.now(),
			})
			.run();
		ids.set(machine.ref, id);
	}

	return ids;
};

const importVolumes = (
	tx: Transaction,
	organizationId: string,
	volumes: PreparedImport["volumes"],
	machineIds: Map<string, string>,
) => {
	const ids = new Map<string, number>();

	for (const volume of volumes) {
		const inserted = tx
			.insert(volumesTable)
			.values({
				shortId: generateShortId(),
				name: volume.name,
				type: volume.sourceKind === "managed" ? volume.config.backend : null,
				status: "unmounted",
				config: volume.sourceKind === "managed" ? volume.config : null,
				sourceKind: volume.sourceKind === "managed" ? "managed" : "filesystem",
				agentId:
					volume.machineRef === null
						? LOCAL_AGENT_ID
						: getRequiredId(machineIds, volume.machineRef, "machine"),
				trustedRootId: volume.sourceKind === "agent-filesystem" ? volume.trustedRootId : null,
				relativePath: volume.sourceKind === "agent-filesystem" ? volume.relativePath : null,
				autoRemount: volume.autoRemount,
				organizationId,
			})
			.returning({ id: volumesTable.id })
			.get();

		if (!inserted) {
			throw new Error(`Failed to import volume ${volume.ref}`);
		}
		ids.set(volume.ref, inserted.id);
	}

	return ids;
};

const importSchedules = (
	tx: Transaction,
	organizationId: string,
	schedules: PreparedImport["backupSchedules"],
	volumeIds: Map<string, number>,
	repositoryIds: Map<string, string>,
) => {
	const ids = new Map<string, number>();

	for (const schedule of schedules) {
		const nextBackupAt = schedule.cronExpression ? calculateNextRun(schedule.cronExpression) : null;
		const shortId = asShortId(schedule.shortId);
		const inserted = tx
			.insert(backupSchedulesTable)
			.values({
				shortId,
				name: schedule.name,
				volumeId: getRequiredId(volumeIds, schedule.volumeRef, "volume"),
				repositoryId: getRequiredId(repositoryIds, schedule.repositoryRef, "repository"),
				enabled: schedule.enabled,
				cronExpression: schedule.cronExpression,
				retentionPolicy: schedule.retentionPolicy,
				excludePatterns: schedule.excludePatterns,
				excludeIfPresent: schedule.excludeIfPresent,
				includePaths: schedule.includePaths,
				includePatterns: schedule.includePatterns,
				nextBackupAt,
				oneFileSystem: schedule.oneFileSystem,
				customResticParams: schedule.customResticParams,
				compressionMode: schedule.compressionMode,
				backupWebhooks: schedule.backupWebhooks,
				sortOrder: schedule.sortOrder,
				maxRetries: schedule.maxRetries,
				retryDelay: schedule.retryDelay,
				organizationId,
			})
			.returning({ id: backupSchedulesTable.id })
			.get();

		if (!inserted) {
			throw new Error(`Failed to import backup schedule ${schedule.ref}`);
		}
		ids.set(schedule.ref, inserted.id);
	}

	return ids;
};

const importDestinations = (
	tx: Transaction,
	organizationId: string,
	destinations: PreparedImport["notificationDestinations"],
) => {
	const ids = new Map<string, number>();

	for (const destination of destinations) {
		const inserted = tx
			.insert(notificationDestinationsTable)
			.values({
				name: destination.name,
				enabled: destination.enabled,
				type: destination.config.type,
				config: destination.config,
				organizationId,
			})
			.returning({ id: notificationDestinationsTable.id })
			.get();

		if (!inserted) {
			throw new Error(`Failed to import notification destination ${destination.ref}`);
		}
		ids.set(destination.ref, inserted.id);
	}

	return ids;
};

export const storeImport = (
	organizationId: string,
	userId: string,
	prepared: PreparedImport,
	replaceExisting = false,
) => {
	const removedMachines = db.transaction((tx) => {
		assertAllowed(tx, organizationId, userId, replaceExisting);
		const org = tx.query.organization.findFirst({ where: { id: organizationId }, columns: { id: true } }).sync();

		if (!org) {
			throw new Error("Organization not found");
		}

		const removed = replaceExisting ? eraseConfiguration(tx, organizationId) : [];

		const machineIds = importMachines(tx, organizationId, prepared.machines);
		const repositoryIds = importRepositories(tx, organizationId, prepared.repositories, machineIds);
		const volumeIds = importVolumes(tx, organizationId, prepared.volumes, machineIds);
		const scheduleIds = importSchedules(tx, organizationId, prepared.backupSchedules, volumeIds, repositoryIds);
		const destinationIds = importDestinations(tx, organizationId, prepared.notificationDestinations);

		for (const mirror of prepared.backupScheduleMirrors) {
			tx.insert(backupScheduleMirrorsTable)
				.values({
					scheduleId: getRequiredId(scheduleIds, mirror.scheduleRef, "backup schedule"),
					repositoryId: getRequiredId(repositoryIds, mirror.repositoryRef, "repository"),
					enabled: mirror.enabled,
				})
				.run();
		}

		for (const notification of prepared.backupScheduleNotifications) {
			tx.insert(backupScheduleNotificationsTable)
				.values({
					scheduleId: getRequiredId(scheduleIds, notification.scheduleRef, "backup schedule"),
					destinationId: getRequiredId(
						destinationIds,
						notification.destinationRef,
						"notification destination",
					),
					notifyOnStart: notification.notifyOnStart,
					notifyOnSuccess: notification.notifyOnSuccess,
					notifyOnWarning: notification.notifyOnWarning,
					notifyOnFailure: notification.notifyOnFailure,
				})
				.run();
		}

		const recoveryKeyExportedAt = new Date();
		tx.insert(organizationSecretsTable)
			.values({ organizationId, resticPassword: prepared.sealedResticPassword })
			.onConflictDoUpdate({
				target: organizationSecretsTable.organizationId,
				set: { resticPassword: prepared.sealedResticPassword },
			})
			.run();
		tx.update(organization).set({ recoveryKeyExportedAt }).where(eq(organization.id, organizationId)).run();
		tx.update(usersTable).set({ hasDownloadedResticPassword: true }).where(eq(usersTable.id, userId)).run();

		return removed;
	});

	return {
		removedMachines,
		repositories: prepared.repositories.length,
		volumes: prepared.volumes.length,
		backupSchedules: prepared.backupSchedules.length,
		notificationDestinations: prepared.notificationDestinations.length,
		backupScheduleMirrors: prepared.backupScheduleMirrors.length,
		backupScheduleNotifications: prepared.backupScheduleNotifications.length,
	};
};
