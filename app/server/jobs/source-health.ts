import type { TableFilter } from "drizzle-orm";
import { logger } from "@zerobyte/core/node";
import { withContext } from "../core/request-context";
import type { Job, JobContext } from "../core/scheduler";
import { db } from "../db/db";
import type { volumesTable } from "../db/schema";
import { readVolume } from "../db/volume";
import { LOCAL_AGENT_ID } from "../modules/agents/constants";
import { volumeService } from "../modules/volumes/volume.service";

const healthCheckCron = "*/30 * * * *";
const recoveryCron = "*/5 * * * *";

const checkVolumes =
	(where: TableFilter<typeof volumesTable>) =>
	async ({ signal }: JobContext) => {
		const volumes = await db.query.volumesTable.findMany({ where });

		for (const volume of volumes) {
			if (signal.aborted) break;

			try {
				await withContext({ organizationId: volume.organizationId }, () =>
					volumeService.ensureHealthyVolume(readVolume(volume), signal),
				);
			} catch (error) {
				if (signal.aborted) break;
				logger.error(`Health check failed for volume ${volume.name}:`, error);
			}
		}
	};

const managed = { sourceKind: "managed", agentId: LOCAL_AGENT_ID } as const;

export class ManagedVolumeHealthCheckJob implements Job {
	readonly cron = healthCheckCron;
	readonly run = checkVolumes({
		...managed,
		OR: [{ status: "mounted" }, { type: "directory", status: "unmounted" }],
	});
}

export class VolumeAutoRemountJob implements Job {
	readonly cron = recoveryCron;
	readonly run = checkVolumes({ ...managed, status: "error" });
}

export class FilesystemSourceHealthCheckJob implements Job {
	readonly cron = healthCheckCron;
	readonly run = checkVolumes({ sourceKind: "filesystem", status: "mounted" });
}

export class FilesystemSourceRecoveryJob implements Job {
	readonly cron = recoveryCron;
	readonly run = checkVolumes({ sourceKind: "filesystem", status: "error" });
}
