import { agentManager } from "../agents/agents-manager";
import { Effect, Result } from "effect";
import { ServiceUnavailableError } from "http-errors-enhanced";
import { executionPlanner, PlanningError, type ScopedRepository } from "~/server/execution/planner";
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
	const plan = executionPlanner.repository(repository);
	return Result.isSuccess(plan) && !!agentManager.findRepositoryAgent(plan.success, repository.type);
};

export const assertRepositoryOnline = (repository: ScopedRepository & { id: string }, destination?: Repository) => {
	const targets = requirePlan(
		destination ? executionPlanner.mirror(repository, destination) : executionPlanner.repository(repository),
	);
	if (!agentManager.findRepositoryAgent(targets, repository.type)) {
		if (repository.type === "local") throw new ServiceUnavailableError(AGENT_OFFLINE_MESSAGE);
		throw unavailableRepositoryAgent();
	}
};

export const createRepositoryRouter = (
	planner: Pick<typeof executionPlanner, "repository" | "serverOperation" | "mirror">,
	loadServer?: Effect.Effect<ServerRepositoryExecution>,
) => {
	const server =
		loadServer ??
		Effect.fail(new PlanningError({ reason: "unsupported", message: "Server Restic is unavailable." }));

	const withRepositoryRestic = <A, E>(
		repository: Repository,
		run: (ops: RepositoryExecution) => Effect.Effect<A, E>,
	) =>
		Effect.gen(function* () {
			const targets = yield* Effect.fromResult(planner.repository(repository));
			return yield* run(agentExecution(repository, targets, planner));
		});

	const snapshotDownload = (repository: Repository) => {
		requirePlan(planner.serverOperation(repository, "download"));
		return (snapshotRef: string, options: DownloadOptions) =>
			Effect.flatMap(server, (adapter) => adapter.download(repository, snapshotRef, options));
	};

	const runRepositoryConsole = (repository: Repository, request: ConsoleRequest) =>
		Effect.gen(function* () {
			yield* Effect.fromResult(planner.serverOperation(repository, "console"));
			const adapter = yield* server;
			return yield* adapter.runConsole(repository, request);
		});

	return { withRepositoryRestic, snapshotDownload, runRepositoryConsole };
};

export const { withRepositoryRestic, snapshotDownload, runRepositoryConsole } = createRepositoryRouter(
	executionPlanner,
	Effect.promise(() => import("./execution/server")),
);
