import { Effect, Layer, Scope } from "effect";
import { Scheduler } from "../../core/scheduler";
import { runDbMigrations } from "../../db/db";
import { agentsService } from "../agents/agents.service";
import { agentConnectionsLayer } from "../agents/controller/layer";
import { makeLocalAgentSupervisor } from "../agents/local/supervisor";
import { runMigrations } from "./migrations";
import { unmountLocalVolumes } from "./shutdown";
import { activateScheduledJobs, prepareStartup } from "./startup";

const startupTask = (run: () => Promise<unknown>) =>
	Effect.tryPromise({ try: run, catch: (error) => (error instanceof Error ? error : new Error(String(error))) });

const initialize = Effect.gen(function* () {
	const startedAt = Date.now();
	yield* startupTask(runDbMigrations);
	yield* startupTask(runMigrations);
	yield* startupTask(() => agentsService.ensureLocalAgent());
	yield* startupTask(() => agentsService.markStaleRemoteAgentsOffline());

	return startedAt;
});

export const applicationLayer = Layer.unwrap(
	Effect.gen(function* () {
		const startedAt = yield* initialize;
		const hostScope = yield* Effect.scope;

		const startup = Effect.gen(function* () {
			yield* Scope.addFinalizer(hostScope, Effect.promise(unmountLocalVolumes));
			yield* startupTask(() => prepareStartup(startedAt));

			const local = yield* makeLocalAgentSupervisor;
			yield* local.start;

			const scheduler = yield* Effect.acquireRelease(
				Effect.sync(() => new Scheduler()),
				(instance) => Effect.promise(() => instance.stop()),
			);
			yield* startupTask(() => activateScheduledJobs(scheduler));
		});

		return Layer.effectDiscard(startup).pipe(Layer.provideMerge(agentConnectionsLayer));
	}),
);
