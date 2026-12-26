import { startRepositoryInitialization } from "../repositories/initialize-pending";
import { Effect, Layer, Scope } from "effect";
import { createApplicationHost } from "../../runtime/application";
import { bindApplicationContext } from "../../runtime/application-context";
import { getProcessSingleton } from "../../utils/process-singleton";
import { AgentState } from "../agents/helpers/runtime-state";
import { createHostCleanup } from "./host-cleanup";
import { Scheduler } from "../../core/scheduler";
import { runDbMigrations } from "../../db/db";
import { agentsService } from "../agents/agents.service";
import { agentConnectionsLayer } from "../agents/controller/layer";
import { makeLocalAgentSupervisor } from "../agents/local/supervisor";
import { runMigrations } from "./migrations";
import { standardJobs } from "../../jobs/standard";
import { prepareStartup } from "./startup";
import { unmountLocalVolumes } from "./shutdown";
import { localStorageDiscoveryLayer } from "../system/storage-discovery/local";
import { localVolumeHostLayer } from "../volumes/volume-host/local";

const standardServices = Layer.mergeAll(agentConnectionsLayer, localVolumeHostLayer, localStorageDiscoveryLayer);

const startupError = (error: unknown) => (error instanceof Error ? error : new Error(String(error)));
const startupTask = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: startupError });

const initialize = Effect.gen(function* () {
	const startedAt = Date.now();
	yield* startupTask(runDbMigrations);
	yield* startupTask(() => agentsService.ensureLocalAgent());
	yield* startupTask(runMigrations);
	yield* startupTask(() => agentsService.markStaleRemoteAgentsOffline());

	return startedAt;
});

const createApplication = () => {
	const host = createHostCleanup();
	const applicationLayer = Layer.unwrap(
		Effect.gen(function* () {
			yield* host.waitForCleanup;
			const startedAt = yield* initialize;
			const hostScope = yield* Effect.scope;

			const startup = Effect.gen(function* () {
				const agents = yield* AgentState;
				const run = bindApplicationContext(yield* Effect.context<Layer.Success<typeof standardServices>>());
				const scheduler = new Scheduler();
				yield* Scope.addFinalizer(
					hostScope,
					host.cleanup(scheduler, () => run(unmountLocalVolumes)),
				);

				const provisioned = yield* startupTask(() => run(() => prepareStartup(startedAt)));

				const local = yield* makeLocalAgentSupervisor(host.worker);
				yield* local.start;
				yield* startRepositoryInitialization(agents.controller, provisioned);

				yield* Effect.addFinalizer(() => Effect.sync(() => scheduler.stop()));
				yield* Effect.try({
					try: () => run(() => scheduler.start(standardJobs())),
					catch: startupError,
				});
			});

			return Layer.effectDiscard(startup).pipe(Layer.provideMerge(standardServices));
		}),
	);

	return createApplicationHost(applicationLayer);
};

export const acquireApplication = () => getProcessSingleton("__zerobyteApplication", createApplication).acquire();
