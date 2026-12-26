import { Context } from "effect";
import { currentApplicationContext, publishConnectionContext } from "../../../runtime/application-context";
import type { createActiveRuns } from "../controller/active-runs";
import type { AgentController } from "../controller/registry";

type AgentRuntimeState = ReturnType<typeof createActiveRuns> & { readonly controller: AgentController };

export class AgentState extends Context.Service<AgentState, AgentRuntimeState>()("zerobyte/AgentState") {}

export const publishAgentRuntime = (state: AgentRuntimeState) =>
	publishConnectionContext(Context.make(AgentState, state));

export const findAgentRuntimeState = () => Context.getOrUndefined(currentApplicationContext(), AgentState);

export const getAgentRuntimeState = () => {
	const state = findAgentRuntimeState();
	if (!state) throw new Error("Agent runtime is unavailable");
	return state;
};
