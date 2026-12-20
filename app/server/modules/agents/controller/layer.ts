import { Effect, Layer } from "effect";
import { config } from "../../../core/config";
import { AgentState, publishAgentRuntime } from "../helpers/runtime-state";
import { listenForRemoteAgents } from "../remote/dev-listener";
import { createActiveRuns } from "./active-runs";
import { scopedAgentListener } from "./listener";
import { createAgentController } from "./registry";

export const agentConnectionsLayer = Layer.effect(
	AgentState,
	Effect.gen(function* () {
		const runs = createActiveRuns();
		const controller = createAgentController(runs.handleAgentManagerEvent);
		const state = { ...runs, controller };
		yield* publishAgentRuntime(state);

		const port = config.devAgentPort;
		if (port) yield* scopedAgentListener(() => listenForRemoteAgents(controller, port));

		yield* Effect.acquireRelease(controller.start, () => controller.stop);
		return state;
	}),
);
