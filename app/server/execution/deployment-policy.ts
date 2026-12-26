import { BUILT_IN_LOCAL_AGENT_ID } from "@zerobyte/contracts/backup-context";
import { Context, Effect, Option } from "effect";
import { currentApplicationContext } from "../runtime/application-context";
import { placementRules } from "./placement";

export type ExecutionCapabilities = {
	mode: "standard" | "controller";
	builtInAgent: boolean;
	remoteAgents: boolean;
	localVolumeHost: boolean;
	serverRestic: boolean;
};

export const createDeploymentPolicy = (capabilities: ExecutionCapabilities) => {
	const supportsMachine = (id: string) =>
		id === BUILT_IN_LOCAL_AGENT_ID ? capabilities.builtInAgent : capabilities.remoteAgents;
	const canStore = (id: string) =>
		id === BUILT_IN_LOCAL_AGENT_ID
			? capabilities.builtInAgent
			: capabilities.mode === "standard" || capabilities.remoteAgents;
	const configuration = placementRules(canStore, capabilities.localVolumeHost);
	const eligible = placementRules(supportsMachine, capabilities.localVolumeHost);
	const provisioning: "atomic" | "best-effort" = capabilities.mode === "controller" ? "atomic" : "best-effort";
	return {
		capabilities,
		provisioning,
		supportsMachine,
		configuration,
		eligible,
		forSchedule: (enabled: boolean) => (enabled ? eligible : configuration),
	};
};

export class DeploymentPolicy extends Context.Service<DeploymentPolicy, ReturnType<typeof createDeploymentPolicy>>()(
	"zerobyte/DeploymentPolicy",
) {}
export const getDeploymentPolicy = () => Context.getUnsafe(currentApplicationContext(), DeploymentPolicy);
export const deploymentPolicy = Effect.serviceOption(DeploymentPolicy).pipe(
	Effect.map(Option.getOrElse(getDeploymentPolicy)),
);
