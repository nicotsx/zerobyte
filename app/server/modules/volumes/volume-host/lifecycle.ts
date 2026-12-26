import { withContext } from "../../../core/request-context";
import { db } from "../../../db/db";
import { logger } from "@zerobyte/core/node";
import { LOCAL_AGENT_ID } from "../../agents/constants";
import { volumeService } from "../volume.service";
import { toMessage } from "../../../utils/errors";
import { getVolumeHost } from "./service";
import { decryptVolumeConfig } from "../volume-config-secrets";

const managed = { agentId: LOCAL_AGENT_ID, sourceKind: "managed" } as const;

export const prepareLocalVolumes = async () => {
	const saved = await db.query.volumesTable.findMany({ where: managed });
	for (const volume of saved) {
		await withContext({ organizationId: volume.organizationId }, async () => {
			try {
				if (!volume.config) throw new Error("Missing managed volume configuration");
				const config = await decryptVolumeConfig(volume.config);
				await volumeService.updateVolume(volume.shortId, { config });
			} catch (err) {
				logger.error(`Failed to update volume ${volume.name}: ${toMessage(err)}`);
			}
		});
	}

	const volumes = await db.query.volumesTable.findMany({
		where: {
			...managed,
			OR: [{ type: "directory" }, { status: "mounted" }, { autoRemount: true, status: "error" }],
		},
	});

	for (const volume of volumes) {
		await withContext({ organizationId: volume.organizationId }, async () => {
			await volumeService.mountVolume(volume.shortId).catch((error) => {
				logger.error(`Error auto-remounting volume ${volume.name} on startup: ${toMessage(error)}`);
			});
		});
	}
};

export const unmountLocalVolumes = async () => {
	const host = getVolumeHost();
	await host.drainMountChanges();
	const volumes = await db.query.volumesTable.findMany({
		where: { ...managed, status: "mounted" },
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

	await host.drainMountChanges();
	await host.cleanupDanglingMounts().catch((error) => logger.warn("Volume cleanup failed:", error));
	if (failures.length) throw new AggregateError(failures, "Failed to unmount local volumes");
};
