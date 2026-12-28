import { Context } from "effect";
import { StorageDiscovery } from "~/server/modules/system/storage-discovery/service";
import { getLocalFilesystemSource, getVolumePath } from "~/server/modules/volumes/volume-host/paths";
import { restoreTarget } from "~/server/modules/volumes/volume-host/restore-target";
import { VolumeHost } from "~/server/modules/volumes/volume-host/service";
import { bindApplicationContext } from "~/server/runtime/application-context";
import { testStorageDiscovery } from "./storage-discovery";

const unexpectedVolumeOperation = async (): Promise<never> => {
	throw new Error("Unexpected volume operation. Provide a test VolumeHost or opt in with useLocalVolumeHost().");
};

const standardDeployment = Context.make(StorageDiscovery, testStorageDiscovery).pipe(
	Context.add(VolumeHost, {
		volumePath: getVolumePath,
		executionSource: (volume) => getLocalFilesystemSource(getVolumePath(volume)),
		restoreTarget,
		run: unexpectedVolumeOperation,
		testConnection: unexpectedVolumeOperation,
		cleanupDanglingMounts: unexpectedVolumeOperation,
		drainMountChanges: unexpectedVolumeOperation,
	}),
);

export const withStandardDeployment = bindApplicationContext(standardDeployment);
