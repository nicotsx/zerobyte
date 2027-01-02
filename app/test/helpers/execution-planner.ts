import { createDeploymentPolicy } from "~/server/execution/deployment-policy";
import { createExecutionPlanner, deploymentLayer } from "~/server/execution/planner";

export const testPolicy = createDeploymentPolicy({
	mode: "standard",
	builtInAgent: true,
	remoteAgents: true,
	localVolumeHost: true,
	serverRestic: true,
});

export const localOnlyPolicy = createDeploymentPolicy({
	mode: "standard",
	builtInAgent: true,
	remoteAgents: false,
	localVolumeHost: true,
	serverRestic: true,
});

export const controllerPolicy = createDeploymentPolicy({
	mode: "controller",
	builtInAgent: false,
	remoteAgents: true,
	localVolumeHost: false,
	serverRestic: false,
});

export const testPlanner = createExecutionPlanner(testPolicy);
export const controllerPlanner = createExecutionPlanner(controllerPolicy);
export const localOnlyPlanner = createExecutionPlanner(localOnlyPolicy);
export const testPlannerLayer = deploymentLayer(testPolicy);
