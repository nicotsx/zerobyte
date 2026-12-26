import { logger } from "@zerobyte/core/node";
import type { Job, JobContext } from "../core/scheduler";
import { cleanupDanglingVolumeMountDirectories } from "../modules/volumes/volume-host/cleanup";

export class CleanupDanglingVolumeMountsJob implements Job {
	readonly cron = "*/5 * * * *";

	async run({ signal }: JobContext) {
		try {
			await cleanupDanglingVolumeMountDirectories(signal);
		} catch (error) {
			if (!signal.aborted) logger.warn("Volume cleanup failed:", error);
		}
	}
}
