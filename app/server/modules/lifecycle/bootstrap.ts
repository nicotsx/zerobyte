import { Effect, Layer, Scope } from "effect";
import { createApplicationHost } from "../../runtime/application";
import { getProcessSingleton } from "../../utils/process-singleton";
import { AgentState, withAgentRuntime } from "../agents/helpers/runtime-state";
import { createLocalAgentLifetime } from "../agents/local/process";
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

const createApplication = () => {
	const localAgent = createLocalAgentLifetime();
	const applicationLayer = Layer.unwrap(
		Effect.gen(function* () {
			yield* localAgent.waitForCleanup;
			const startedAt = yield* initialize;
			const hostScope = yield* Effect.scope;

			const startup = Effect.gen(function* () {
				const agents = yield* AgentState;
				yield* Scope.addFinalizer(hostScope, localAgent.afterExit(unmountLocalVolumes));
				yield* startupTask(() => withAgentRuntime(agents, () => prepareStartup(startedAt)));

				const local = yield* makeLocalAgentSupervisor(localAgent.worker);
				yield* local.start;

				const scheduler = yield* Effect.acquireRelease(
					Effect.sync(() => new Scheduler()),
					(instance) => Effect.promise(() => instance.stop()),
				);

				yield* Scope.addFinalizer(
					hostScope,
					Effect.promise(() => scheduler.drain()),
				);
				yield* startupTask(() => withAgentRuntime(agents, () => activateScheduledJobs(scheduler)));
			});

			return Layer.effectDiscard(startup).pipe(Layer.provideMerge(agentConnectionsLayer));
		}),
	);

	return createApplicationHost(applicationLayer);
};

export const acquireApplication = () => getProcessSingleton("__zerobyteApplication", createApplication).acquire();
