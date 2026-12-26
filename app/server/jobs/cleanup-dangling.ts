import { logger } from "@zerobyte/core/node";
import type { Job, JobContext } from "../core/scheduler";
import { getVolumeHost } from "../modules/volumes/volume-host/service";

export class CleanupDanglingVolumeMountsJob implements Job {
	readonly cron = "*/5 * * * *";

	async run({ signal }: JobContext) {
		try {
			await getVolumeHost().cleanupDanglingMounts(signal);
		} catch (error) {
			if (!signal.aborted) logger.warn("Volume cleanup failed:", error);
		}
	}
}
