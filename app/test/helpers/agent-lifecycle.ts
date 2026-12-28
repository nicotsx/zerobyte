import { beforeEach } from "vitest";
import { useBareDeployment } from "./application-context";
import { Context, type Effect, Layer } from "effect";
import { createApplicationHost } from "~/server/runtime/application";
import { agentConnectionsLayer } from "~/server/modules/agents/controller/layer";
import { makeLocalAgentSupervisor } from "~/server/modules/agents/local/supervisor";
import { runEffectPromise } from "~/server/utils/errors";

export const useTestController = () => {
	useBareDeployment();
	beforeEach(async () => {
		const app = await createApplicationHost(agentConnectionsLayer).acquire();
		return app.release;
	});
};

class LocalSupervisor extends Context.Service<
	LocalSupervisor,
	Effect.Success<ReturnType<typeof makeLocalAgentSupervisor>>
>()("test/LocalSupervisor") {}

export const startTestAgents = async () => {
	const layer = Layer.effect(LocalSupervisor, makeLocalAgentSupervisor({ localAgent: null })).pipe(
		Layer.provideMerge(agentConnectionsLayer),
	);
	const app = await createApplicationHost(layer).acquire();
	const local = await app.runPromise(LocalSupervisor);

	return {
		startLocalAgent: () => runEffectPromise(local.start),
		stopLocalAgent: () => runEffectPromise(local.stop),
		release: app.release,
	};
};
