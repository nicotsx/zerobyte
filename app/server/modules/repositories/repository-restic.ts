import { Effect } from "effect";
import { ServiceUnavailableError } from "http-errors-enhanced";
import { executionPlanner, PlanningError } from "~/server/execution/planner";
import { requirePlan } from "~/server/execution/require-plan";
import type { Repository } from "~/server/db/schema";
import { agentManager } from "../agents/agents-manager";
import { AGENT_OFFLINE_MESSAGE } from "../agents/constants";
import { agentExecution } from "./execution/agent";
import type {
	ConsoleRequest,
	DownloadOptions,
	RepositoryExecution,
	ServerRepositoryExecution,
} from "./execution/operations";

export const isRepositoryMachineOnline = (agentId: string) => agentManager.isAgentReady(agentId);

export const assertAgentOnline = (agentId: string) => {
	if (!isRepositoryMachineOnline(agentId)) throw new ServiceUnavailableError(AGENT_OFFLINE_MESSAGE);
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
			const target = yield* Effect.fromResult(planner.repository(repository));
			return yield* run(agentExecution(repository, target, planner));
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
