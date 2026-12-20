import { logger } from "@zerobyte/core/node";
import { Job, type JobContext } from "../core/scheduler";
import { cleanupDanglingVolumeMountDirectories } from "../modules/volumes/volume-host/cleanup";

export class CleanupDanglingVolumeMountsJob extends Job {
	async run({ signal }: JobContext) {
		try {
			await cleanupDanglingVolumeMountDirectories(signal);
		} catch (error) {
			if (!signal.aborted) logger.warn("Volume cleanup failed:", error);
		}
	}
}
