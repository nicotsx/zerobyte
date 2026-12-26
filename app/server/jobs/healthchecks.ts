import type { Job, JobContext } from "../core/scheduler";
import { volumeService } from "../modules/volumes/volume.service";
import { logger } from "@zerobyte/core/node";
import { readVolume } from "../db/volume";
import { db } from "../db/db";
import { withContext } from "../core/request-context";

export class VolumeHealthCheckJob implements Job {
	readonly cron = "*/30 * * * *";

	async run({ signal }: JobContext) {
		logger.debug("Running health check for all volumes...");

		const volumes = await db.query.volumesTable.findMany({
			where: {
				OR: [{ type: "directory" }, { status: "mounted" }, { status: "error" }],
			},
		});

		for (const volume of volumes) {
			if (signal.aborted) break;
			try {
				await withContext({ organizationId: volume.organizationId }, async () => {
					await volumeService.ensureHealthyVolume(readVolume(volume), signal);
				});
			} catch (error) {
				if (signal.aborted) break;
				logger.error(`Health check failed for volume ${volume.name}:`, error);
			}
		}

		return { done: true, timestamp: new Date() };
	}
}
