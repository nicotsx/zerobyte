import { Scope } from "effect";
import { acquireApplication } from "~/server/runtime/application";
import { agentConnectionsLayer } from "~/server/modules/agents/controller/layer";
import { makeLocalAgentSupervisor } from "~/server/modules/agents/local/supervisor";
import { runEffectPromise } from "~/server/utils/errors";

export const startTestAgents = async () => {
	const { runtime, release } = await acquireApplication(agentConnectionsLayer);
	const local = await runtime.runPromise(makeLocalAgentSupervisor.pipe(Scope.provide(runtime.scope)));

	return {
		startLocalAgent: () => runEffectPromise(local.start),
		stopLocalAgent: () => runEffectPromise(local.stop),
		release,
	};
};
