import { Context } from "effect";
import { aroundEach } from "vitest";
import { ExecutionPlanner, createExecutionPlanner } from "~/server/execution/planner";
import { DeploymentPolicy } from "~/server/execution/deployment-policy";
import { controllerPolicy, testPolicy, controllerPlanner, testPlanner, localOnlyPolicy } from "./execution-planner";
import { controllerStorageDiscovery } from "~/server/modules/system/storage-discovery/controller";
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
	Context.add(DeploymentPolicy, testPolicy),
	Context.add(ExecutionPlanner, testPlanner),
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
export const bindStandardDeployment = (policy: DeploymentPolicy["Service"]) =>
	bindApplicationContext(
		standardDeployment.pipe(
			Context.add(DeploymentPolicy, policy),
			Context.add(ExecutionPlanner, createExecutionPlanner(policy)),
		),
	);

export const withLocalOnlyDeployment = bindStandardDeployment(localOnlyPolicy);

const controllerDeployment = Context.make(ExecutionPlanner, controllerPlanner).pipe(
	Context.add(DeploymentPolicy, controllerPolicy),
	Context.add(StorageDiscovery, controllerStorageDiscovery),
);

export const withControllerDeployment = bindApplicationContext(controllerDeployment);
export const useControllerDeployment = () => aroundEach(withControllerDeployment);
