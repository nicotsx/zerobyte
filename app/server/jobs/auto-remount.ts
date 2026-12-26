import type { Job, JobContext } from "../core/scheduler";
import { volumeService } from "../modules/volumes/volume.service";
import { logger } from "@zerobyte/core/node";
import { readVolume } from "../db/volume";
import { db } from "../db/db";
import { withContext } from "../core/request-context";

export class VolumeAutoRemountJob implements Job {
	readonly cron = "*/5 * * * *";

	async run({ signal }: JobContext) {
		logger.debug("Running auto-remount for all errored volumes...");

		const volumes = await db.query.volumesTable.findMany({
			where: { status: "error" },
		});

		for (const volume of volumes) {
			if (signal.aborted) break;
			try {
				await withContext({ organizationId: volume.organizationId }, async () => {
					await volumeService.ensureHealthyVolume(readVolume(volume), signal);
				});
			} catch (err) {
				if (signal.aborted) break;
				logger.error(`Failed to recover volume ${volume.name}:`, err);
			}
		}

		return { done: true, timestamp: new Date() };
	}
}
