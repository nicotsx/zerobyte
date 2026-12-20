import { type Context, Effect, Exit, Layer, Scope, Semaphore } from "effect";
import { config } from "../../core/config";
import { runEffectPromise } from "../../utils/errors";
import { getProcessSingleton } from "../../utils/process-singleton";
import { getAgentController } from "./agents-manager";
import { AgentConnections } from "./controller/connections";
import { scopedAgentListener } from "./controller/listener";
import { createLocalAgentSupervisor } from "./local/supervisor";
import { listenForRemoteAgents } from "./remote/dev-listener";

const agentConnectionsLayer = Layer.effect(
	AgentConnections,
	Effect.gen(function* () {
		const controller = getAgentController();
		const port = config.devAgentPort;

		if (port) yield* scopedAgentListener(() => listenForRemoteAgents(controller, port));

		return yield* Effect.acquireRelease(controller.start.pipe(Effect.as(controller)), (c) => c.stop);
	}),
);

const createAgentLifecycle = () => {
	const transition = Semaphore.makeUnsafe(1).withPermits(1);
	let active: { scope: Scope.Closeable; context: Context.Context<AgentConnections> } | undefined;
	let local: ReturnType<typeof createLocalAgentSupervisor> | undefined;

	const startController = Effect.gen(function* () {
		if (active) return;

		const scope = yield* Scope.make();
		const context = yield* Layer.buildWithScope(agentConnectionsLayer, scope).pipe(
			Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
		);
		active = { scope, context };
	});

	const stopController = Effect.gen(function* () {
		if (!active) return;

		const { scope } = active;
		active = undefined;
		yield* Scope.close(scope, Exit.void);
	});

	const startLocal = Effect.suspend(() => {
		if (!active) return Effect.fail(new Error("Cannot start the local agent before the controller"));

		local ??= createLocalAgentSupervisor();
		return local.start.pipe(Effect.provide(active.context), Scope.provide(active.scope));
	});

	const stopLocal = Effect.suspend(() => local?.stop ?? Effect.void);

	return {
		startController: transition(startController),
		stopController: transition(stopLocal.pipe(Effect.ensuring(stopController))),
		startLocal: transition(startLocal).pipe(Effect.flatten),
		stopLocal: transition(stopLocal),
	};
};

const lifecycle = () => getProcessSingleton("__zerobyteAgentLifecycle", createAgentLifecycle);

export const startAgentController = () => runEffectPromise(lifecycle().startController);
export const stopAgentController = () => runEffectPromise(lifecycle().stopController);
export const startLocalAgent = () => runEffectPromise(lifecycle().startLocal);
// fallow-ignore-next-line unused-export
export const stopLocalAgent = () => runEffectPromise(lifecycle().stopLocal);
