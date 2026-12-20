import { builtinRepositories } from "../../../apps/agent/src/repository-access";
import { encodeResticFailure, decodeResticFailure } from "@zerobyte/contracts/agent-protocol";
import { Effect } from "effect";
import { beforeEach, vi } from "vitest";
import { runResticCommand } from "../../../apps/agent/src/commands/restic-command";
import { restic } from "~/server/core/restic";
import { agentManager } from "~/server/modules/agents/agents-manager";
import { LOCAL_AGENT_ID } from "~/server/modules/agents/constants";

export const mockBuiltinRepositoryAgent = () => {
	const ready = agentManager.isAgentReady;
	const readiness = vi
		.spyOn(agentManager, "isAgentReady")
		.mockImplementation((id) => id === LOCAL_AGENT_ID || ready(id));
	const selection = vi
		.spyOn(agentManager, "findRepositoryAgent")
		.mockImplementation((targets) => targets.find((target) => agentManager.isAgentReady(target.agentId)));
	const dispatch = agentManager.runResticCommand;
	const spy = vi.spyOn(agentManager, "runResticCommand").mockImplementation((id, request) => {
		if (id !== LOCAL_AGENT_ID) return dispatch(id, request);
		const result: ReturnType<typeof dispatch> = runResticCommand(restic, request, {
			signal: request.signal,
			onMessage: request.onMessage,
			diagnostic: builtinRepositories.diagnostic,
		});
		return result.pipe(
			Effect.mapError((error) =>
				decodeResticFailure(encodeResticFailure(error, builtinRepositories.diagnostic(error))),
			),
		);
	});
	return () => {
		spy.mockRestore();
		selection.mockRestore();
		readiness.mockRestore();
	};
};

export const useBuiltinRepositoryAgent = () => beforeEach(mockBuiltinRepositoryAgent);
