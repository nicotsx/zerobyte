import { Layer } from "effect";
import { runEffectPromise } from "../../../utils/errors";
import { getLocalFilesystemSource, getVolumePath } from "./paths";
import { restoreTarget } from "./restore-target";
import { decryptVolumeConfig } from "../volume-config-secrets";
import { createVolumeBackend } from ".";
import { cleanupDanglingVolumeMountDirectories } from "./cleanup";
import { testVolumeConnection } from "./operations";
import { VolumeHost } from "./service";
import { drainMountChanges } from "./timeout";

export const localVolumeHost = VolumeHost.of({
	volumePath: getVolumePath,
	executionSource: (volume) => getLocalFilesystemSource(getVolumePath(volume)),
	restoreTarget,
	async run(volume, operation) {
		const config = await decryptVolumeConfig(volume.config);
		return createVolumeBackend(config, getVolumePath(volume))[operation]();
	},
	async testConnection(config) {
		const resolved = await decryptVolumeConfig(config);
		return runEffectPromise(testVolumeConnection(resolved));
	},
	cleanupDanglingMounts: cleanupDanglingVolumeMountDirectories,
	drainMountChanges,
});

export const localVolumeHostLayer = Layer.succeed(VolumeHost, localVolumeHost);
