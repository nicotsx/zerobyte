import { withContext } from "../../core/request-context";
import { db } from "../../db/db";
import { logger } from "@zerobyte/core/node";
import { LOCAL_AGENT_ID } from "../agents/constants";
import { volumeService } from "../volumes/volume.service";
import { toMessage } from "../../utils/errors";
import { drainMountChanges } from "../volumes/volume-host/timeout";
import { cleanupDanglingVolumeMountDirectories } from "../volumes/volume-host/cleanup";

export const unmountLocalVolumes = async () => {
	await drainMountChanges();
	const volumes = await db.query.volumesTable.findMany({
		where: {
			AND: [{ agentId: LOCAL_AGENT_ID }, { sourceKind: "managed" }, { status: "mounted" }],
		},
	});

	const failures: Error[] = [];
	for (const volume of volumes) {
		if (volume.type === "directory") continue;

		try {
			const result = await withContext({ organizationId: volume.organizationId }, () =>
				volumeService.unmountVolume(volume.shortId, { persistStatus: false }),
			);

			if (result.status !== "unmounted") throw new Error(result.error ?? result.status);
			logger.info(`Unmounted volume ${volume.name}`);
		} catch (error) {
			const failure = new Error(`Failed to unmount ${volume.name}: ${toMessage(error)}`, { cause: error });
			logger.error(failure.message);
			failures.push(failure);
		}
	}

	await drainMountChanges();
	await cleanupDanglingVolumeMountDirectories().catch((error) => logger.warn("Volume cleanup failed:", error));
	if (failures.length) throw new AggregateError(failures, "Failed to unmount local volumes");
};
