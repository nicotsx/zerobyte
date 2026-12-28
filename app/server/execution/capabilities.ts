import type { config } from "../core/config";
import { getInstanceFeatures } from "../lib/permission-service";
import type { ExecutionCapabilities } from "./deployment-policy";

export const executionCapabilities = (instance: typeof config): ExecutionCapabilities => {
	const standard = instance.deploymentMode === "standard";
	return {
		mode: instance.deploymentMode,
		builtInAgent: standard,
		remoteAgents: getInstanceFeatures(instance).remoteAgents,
		localVolumeHost: standard,
		serverRestic: standard,
	};
};
