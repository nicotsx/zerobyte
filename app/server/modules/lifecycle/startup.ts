import { db } from "../../db/db";
import { logger } from "@zerobyte/core/node";
import { volumeService } from "../volumes/volume.service";
import { repositoriesService } from "../repositories/repositories.service";
import { notificationsService } from "../notifications/notifications.service";
import { cache } from "~/server/utils/cache";
import { withContext } from "~/server/core/request-context";
import { pruneExpiredMirrorStatus } from "../backups/commands/mirror-status-command";
import { backupsService } from "../backups/backups.service";
import { config } from "~/server/core/config";
import { syncStartupResources } from "../provisioning/provisioning";
import { toMessage } from "~/server/utils/errors";
import { RESTART_TASK_ERROR, taskStore } from "../tasks/tasks.store";
import { decryptNotificationConfig } from "../notifications/notification-config-secrets";

const ensureLatestConfigurationSchema = async () => {
	const volumes = await db.query.volumesTable.findMany({ where: { sourceKind: "filesystem" } });

	for (const volume of volumes) {
		await withContext({ organizationId: volume.organizationId }, async () => {
			try {
				await volumeService.updateVolume(volume.shortId, {});
			} catch (err) {
				logger.error(`Failed to update volume ${volume.name}: ${String(err)}`);
			}
		});
	}

	const repositories = await db.query.repositoriesTable.findMany({});

	for (const repo of repositories) {
		await withContext({ organizationId: repo.organizationId }, async () => {
			await repositoriesService.updateRepository(repo.shortId, {}).catch((err) => {
				logger.error(`Failed to update repository ${repo.name}: ${err}`);
			});
		});
	}

	const notifications = await db.query.notificationDestinationsTable.findMany({});

	for (const notification of notifications) {
		await withContext({ organizationId: notification.organizationId }, async () => {
			try {
				const config = await decryptNotificationConfig(notification.config);
				await notificationsService.updateDestination(notification.id, { ...notification, config });
			} catch (err) {
				logger.error(`Failed to update notification destination ${notification.id}: ${String(err)}`);
			}
		});
	}
};

export const prepareStartup = async (bootstrapStartedAt?: number) => {
	cache.clear();

	try {
		pruneExpiredMirrorStatus();
	} catch (error) {
		logger.warn(`Failed to prune expired mirror status: ${toMessage(error)}`);
	}

	const staleTasks = db.transaction((tx) => {
		const tasks = taskStore.markActiveStaleInTransaction(tx, {
			error: RESTART_TASK_ERROR,
			createdBefore: bootstrapStartedAt,
		});
		backupsService.recoverInterruptedBackups(tx, tasks, bootstrapStartedAt);
		return tasks;
	});

	for (const task of staleTasks) taskStore.publishHistoryChanged(task);
	if (staleTasks.length) logger.warn(`Marked ${staleTasks.length} active task(s) stale during startup`);

	const provisioned = await syncStartupResources(config.provisioningPath);

	await ensureLatestConfigurationSchema();

	const { deletedSchedules } = await backupsService.cleanupOrphanedSchedules().catch((err) => {
		logger.error(`Failed to cleanup orphaned backup schedules on startup: ${err.message}`);
		return { deletedSchedules: 0 };
	});

	if (deletedSchedules > 0) {
		logger.warn(`Removed ${deletedSchedules} orphaned backup schedule(s) during startup`);
	}

	return provisioned;
};
