import { serverHasRuntimeFeature } from "~/server/lib/permission-service";
import { CleanupDanglingVolumeMountsJob } from "../../jobs/cleanup-dangling";
import { Scheduler } from "../../core/scheduler";
import { db } from "../../db/db";
import { logger } from "@zerobyte/core/node";
import { volumeService } from "../volumes/volume.service";
import { VolumeHealthCheckJob } from "../../jobs/healthchecks";
import { RepositoryHealthCheckJob } from "../../jobs/repository-healthchecks";
import { BackupExecutionJob } from "../../jobs/backup-execution";
import { repositoriesService } from "../repositories/repositories.service";
import { notificationsService } from "../notifications/notifications.service";
import { VolumeAutoRemountJob } from "~/server/jobs/auto-remount";
import { cache } from "~/server/utils/cache";
import { withContext } from "~/server/core/request-context";
import { pruneExpiredMirrorStatus } from "../backups/commands/mirror-status-command";
import { backupsService } from "../backups/backups.service";
import { config } from "~/server/core/config";
import { syncProvisionedResources } from "../provisioning/provisioning";
import { toMessage } from "~/server/utils/errors";
import { LOCAL_AGENT_ID } from "../agents/constants";
import { RESTART_TASK_ERROR, taskStore } from "../tasks/tasks.store";
import { decryptNotificationConfig } from "../notifications/notification-config-secrets";
import { decryptVolumeConfig } from "../volumes/volume-config-secrets";

const ensureLatestConfigurationSchema = async () => {
	const volumes = await db.query.volumesTable.findMany({});

	for (const volume of volumes) {
		await withContext({ organizationId: volume.organizationId }, async () => {
			try {
				let update: Parameters<typeof volumeService.updateVolume>[1] = {};
				if (volume.sourceKind !== "filesystem" && volume.config) {
					update = { config: await decryptVolumeConfig(volume.config) };
				}

				await volumeService.updateVolume(volume.shortId, update);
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

	let staleTasks: ReturnType<typeof taskStore.markActiveStale> = [];
	try {
		pruneExpiredMirrorStatus();
		staleTasks = taskStore.markActiveStale({
			error: RESTART_TASK_ERROR,
			createdBefore: bootstrapStartedAt,
		});
		if (staleTasks.length > 0) {
			logger.warn(`Marked ${staleTasks.length} active task(s) stale during startup`);
		}
	} catch (err) {
		logger.error(`Failed to mark stale tasks on startup: ${toMessage(err)}`);
	}

	await backupsService.recoverInterruptedBackups(staleTasks, bootstrapStartedAt).catch((err) => {
		logger.error(`Failed to recover interrupted backup schedules on startup: ${err.message}`);
	});

	await Scheduler.clear();

	await syncProvisionedResources(config.provisioningPath).catch((error) => {
		logger.error(`Provisioning sync failed: ${toMessage(error)}`);
	});

	await ensureLatestConfigurationSchema();

	const volumes = await db.query.volumesTable.findMany({
		where: {
			AND: [
				{ agentId: LOCAL_AGENT_ID },
				{ sourceKind: "managed" },
				{
					OR: [
						{ type: "directory" },
						{ status: "mounted" },
						{ AND: [{ autoRemount: true }, { status: "error" }] },
					],
				},
			],
		},
	});

	for (const volume of volumes) {
		await withContext({ organizationId: volume.organizationId }, async () => {
			await volumeService.mountVolume(volume.shortId).catch((error) => {
				logger.error(`Error auto-remounting volume ${volume.name} on startup: ${toMessage(error)}`);
			});
		});
	}

	const { deletedSchedules } = await backupsService.cleanupOrphanedSchedules().catch((err) => {
		logger.error(`Failed to cleanup orphaned backup schedules on startup: ${err.message}`);
		return { deletedSchedules: 0 };
	});

	if (deletedSchedules > 0) {
		logger.warn(`Removed ${deletedSchedules} orphaned backup schedule(s) during startup`);
	}
};

export const activateScheduledJobs = async () => {
	await Scheduler.start();

	if (serverHasRuntimeFeature("localFilesystem"))
		Scheduler.build(CleanupDanglingVolumeMountsJob).schedule("*/5 * * * *");
	Scheduler.build(VolumeHealthCheckJob).schedule("*/30 * * * *");
	Scheduler.build(RepositoryHealthCheckJob).schedule("50 12 * * *");
	Scheduler.build(BackupExecutionJob).schedule("* * * * *");
	Scheduler.build(VolumeAutoRemountJob).schedule("*/5 * * * *");
};
