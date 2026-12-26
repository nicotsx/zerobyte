import { Effect } from "effect";
import type { Job, Scheduler } from "../../core/scheduler";
import { runDbMigrations } from "../../db/db";
import type { Repository } from "../../db/schema";
import { agentsService } from "../agents/agents.service";
import { AgentState } from "../agents/helpers/runtime-state";
import { startRepositoryInitialization } from "../repositories/initialize-pending";
import { runMigrations } from "./migrations";

const startupError = (error: unknown) => (error instanceof Error ? error : new Error(String(error)));
export const startupTask = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: startupError });

export const initializeDatabase = (beforeMigrations: Effect.Effect<unknown, Error>) =>
	Effect.gen(function* () {
		const startedAt = Date.now();
		yield* startupTask(runDbMigrations);
		yield* beforeMigrations;
		yield* startupTask(runMigrations);
		yield* startupTask(() => agentsService.markStaleRemoteAgentsOffline());
		return startedAt;
	});

export const startBackgroundWork = (
	provisioned: readonly Repository[],
	scheduler: Scheduler,
	run: <A>(work: () => A) => A,
	jobs: () => readonly Job[],
) =>
	Effect.gen(function* () {
		const { controller } = yield* AgentState;
		yield* startRepositoryInitialization(controller, provisioned);

		yield* Effect.addFinalizer(() => Effect.sync(() => scheduler.stop()));
		yield* Effect.try({ try: () => run(() => scheduler.start(jobs())), catch: startupError });
	});
