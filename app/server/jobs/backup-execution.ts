import type { Job, JobContext } from "../core/scheduler";
import { backupsService } from "../modules/backups/backups.service";
import { logger } from "@zerobyte/core/node";
import { db } from "../db/db";
import { withContext } from "../core/request-context";

export class BackupExecutionJob implements Job {
	readonly cron = "* * * * *";

	async run({ signal, track }: JobContext) {
		logger.debug("Checking for backup schedules to execute...");

		const organizations = await db.query.organization.findMany({});

		let totalExecuted = 0;

		for (const org of organizations) {
			if (signal.aborted) break;
			await withContext({ organizationId: org.id }, async () => {
				const scheduleIds = await backupsService.getSchedulesToExecute();

				if (signal.aborted || scheduleIds.length === 0) {
					return;
				}

				logger.info(`Found ${scheduleIds.length} backup schedule(s) to execute for organization ${org.name}`);

				for (const scheduleId of scheduleIds) {
					track(
						backupsService.runScheduledBackup(scheduleId, signal).catch((err: Error) => {
							logger.error(`Error executing backup for schedule ${scheduleId}:`, err);
						}),
					);
				}

				totalExecuted += scheduleIds.length;
			});
		}

		if (totalExecuted === 0) {
			logger.debug("No backup schedules to execute");
		}

		return { done: true, timestamp: new Date(), executed: totalExecuted };
	}
}
