import { RUNTIME_FEATURES, type RuntimeFeature } from "~/lib/permission-policy";
import { config } from "~/server/core/config";

export const getInstanceFeatures = (instance = config): Record<RuntimeFeature, boolean> => {
	const runtimeFeatures = RUNTIME_FEATURES[instance.runtime];

	return { ...runtimeFeatures, remoteAgents: runtimeFeatures.remoteAgents && instance.flags.enableRemoteAgents };
};

export function serverHasRuntimeFeature(feature: RuntimeFeature) {
	return getInstanceFeatures()[feature];
}
