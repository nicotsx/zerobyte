import { AsyncLocalStorage } from "node:async_hooks";
import { Context, Effect } from "effect";
import { getProcessSingleton } from "../../../utils/process-singleton";
import type { createActiveRuns } from "../controller/active-runs";
import type { AgentController } from "../controller/registry";

type AgentRuntimeState = ReturnType<typeof createActiveRuns> & { readonly controller: AgentController };

export class AgentState extends Context.Service<AgentState, AgentRuntimeState>()("zerobyte/AgentState") {}

const bindings = getProcessSingleton("__zerobyteAgentBindings", () => ({
	local: new AsyncLocalStorage<AgentRuntimeState>(),
	current: undefined as AgentRuntimeState | undefined,
}));

export const withAgentRuntime = <A>(state: AgentRuntimeState, run: () => A) => bindings.local.run(state, run);

export const publishAgentRuntime = (state: AgentRuntimeState) =>
	Effect.acquireRelease(
		Effect.suspend(() => {
			if (bindings.current) return Effect.fail(new Error("An agent runtime is already active"));
			bindings.current = state;
			return Effect.void;
		}),
		() =>
			Effect.sync(() => {
				bindings.current = undefined;
			}),
	);

export const findAgentRuntimeState = () => bindings.local.getStore() ?? bindings.current;

export const getAgentRuntimeState = () => {
	const state = findAgentRuntimeState();
	if (!state) throw new Error("Agent runtime is unavailable");
	return state;
};
