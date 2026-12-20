import { Context, Effect, Layer } from "effect";
import { config } from "../../../core/config";
import { getAgentController } from "../agents-manager";
import type { AgentController } from "./registry";
import { scopedAgentListener } from "./listener";
import { AgentState } from "../helpers/runtime-state";
import { listenForRemoteAgents } from "../remote/dev-listener";

export class AgentConnections extends Context.Service<AgentConnections, AgentController>()(
	"zerobyte/AgentConnections",
) {}

export const agentConnectionsLayer = Layer.effect(
	AgentConnections,
	Effect.gen(function* () {
		const state = yield* AgentState;
		const controller = getAgentController(state);
		const port = config.devAgentPort;

		if (port) yield* scopedAgentListener(() => listenForRemoteAgents(controller, port));

		return yield* Effect.acquireRelease(
			controller.start.pipe(Effect.as(controller)),
			(connections) => connections.stop,
		);
	}),
);
