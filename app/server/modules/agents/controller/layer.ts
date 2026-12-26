import { Context, Effect, Layer } from "effect";
import { config } from "../../../core/config";
import { DeploymentPolicy } from "../../../execution/deployment-policy";
import { ExecutionPlanner } from "../../../execution/planner";
import { publishConnectionContext } from "../../../runtime/application-context";
import { AgentState } from "../helpers/runtime-state";
import { listenForRemoteAgents } from "../remote/dev-listener";
import { createActiveRuns } from "./active-runs";
import { scopedAgentListener } from "./listener";
import { createAgentController } from "./registry";

export const agentConnectionsLayer = Layer.effect(
	AgentState,
	Effect.gen(function* () {
		const planner = yield* ExecutionPlanner;
		const policy = yield* DeploymentPolicy;
		const runs = createActiveRuns();
		const controller = createAgentController(runs.handleAgentManagerEvent);
		const state = { ...runs, controller };
		const connections = Context.make(AgentState, state).pipe(
			Context.add(ExecutionPlanner, planner),
			Context.add(DeploymentPolicy, policy),
		);
		yield* publishConnectionContext(connections);

		const port = config.devAgentPort;
		if (port) yield* scopedAgentListener(() => listenForRemoteAgents(controller, port));

		yield* Effect.acquireRelease(controller.start, () => controller.stop);
		return state;
	}),
);
