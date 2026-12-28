import { agentManager } from "../agents/agents-manager";
import { Effect, Result } from "effect";
import { ServiceUnavailableError } from "http-errors-enhanced";
import {
	executionPlanner,
	getExecutionPlanner,
	type AgentTarget,
	type ScopedRepository,
} from "~/server/execution/planner";
import { requirePlan } from "~/server/execution/require-plan";
import type { Repository } from "~/server/db/schema";
import { AGENT_OFFLINE_MESSAGE } from "../agents/constants";
import { agentExecution, unavailableRepositoryAgent } from "./execution/agent";
import type {
	ConsoleRequest,
	DownloadOptions,
	RepositoryExecution,
	ServerRepositoryExecution,
} from "./execution/operations";

export const isRepositoryMachineOnline = (repository: Repository) => {
	const plan = getExecutionPlanner().repository(repository);
	return Result.isSuccess(plan) && !!agentManager.findRepositoryAgent(plan.success, repository.type);
};

export const assertRepositoryTargetsOnline = (targets: readonly AgentTarget[], backend: Repository["type"]) => {
	if (agentManager.findRepositoryAgent(targets, backend)) return;
	if (backend === "local") throw new ServiceUnavailableError(AGENT_OFFLINE_MESSAGE);
	throw unavailableRepositoryAgent();
};

export const assertRepositoryOnline = (repository: ScopedRepository) =>
	assertRepositoryTargetsOnline(requirePlan(getExecutionPlanner().repository(repository)), repository.type);

const serverAdapter = (repository: Repository, operation: "download" | "console") =>
	Effect.gen(function* () {
		const planner = yield* executionPlanner;
		yield* Effect.fromResult(planner.serverOperation(repository, operation));
		return yield* Effect.promise((): Promise<ServerRepositoryExecution> => import("./execution/server"));
	});

export const withRepositoryRestic = <A, E>(
	repository: Repository,
	run: (ops: RepositoryExecution) => Effect.Effect<A, E>,
) =>
	Effect.gen(function* () {
		const planner = yield* executionPlanner;
		const targets = yield* Effect.fromResult(planner.repository(repository));
		return yield* run(agentExecution(repository, targets, planner));
	});

export const snapshotDownload = (repository: Repository) => {
	requirePlan(getExecutionPlanner().serverOperation(repository, "download"));
	return (snapshotRef: string, options: DownloadOptions) =>
		Effect.flatMap(serverAdapter(repository, "download"), (adapter) =>
			adapter.download(repository, snapshotRef, options),
		);
};

export const runRepositoryConsole = (repository: Repository, request: ConsoleRequest) =>
	Effect.flatMap(serverAdapter(repository, "console"), (adapter) => adapter.runConsole(repository, request));
