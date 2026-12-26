import { Effect, Layer, Scope } from "effect";
import { Scheduler } from "../../core/scheduler";
import { standardJobs } from "../../jobs/standard";
import { createApplicationHost } from "../../runtime/application";
import { bindApplicationContext } from "../../runtime/application-context";
import { getProcessSingleton } from "../../utils/process-singleton";
import { agentsService } from "../agents/agents.service";
import { agentConnectionsLayer } from "../agents/controller/layer";
import { makeLocalAgentSupervisor } from "../agents/local/supervisor";
import { localStorageDiscoveryLayer } from "../system/storage-discovery/local";
import { prepareLocalVolumes, unmountLocalVolumes } from "../volumes/volume-host/lifecycle";
import { localVolumeHostLayer } from "../volumes/volume-host/local";
import { createHostCleanup } from "./host-cleanup";
import { initializeDatabase, startBackgroundWork, startupTask } from "./shared";
import { prepareStartup } from "./startup";

const standardServices = Layer.mergeAll(agentConnectionsLayer, localVolumeHostLayer, localStorageDiscoveryLayer);

const createStandardApplication = () => {
	const host = createHostCleanup();
	const applicationLayer = Layer.unwrap(
		Effect.gen(function* () {
			yield* host.waitForCleanup;
			const startedAt = yield* initializeDatabase(startupTask(() => agentsService.ensureLocalAgent()));
			const hostScope = yield* Effect.scope;

			const startup = Effect.gen(function* () {
				const run = bindApplicationContext(yield* Effect.context<Layer.Success<typeof standardServices>>());
				const scheduler = new Scheduler();
				yield* Scope.addFinalizer(
					hostScope,
					host.cleanup(scheduler, () => run(unmountLocalVolumes)),
				);

				const provisioned = yield* startupTask(() => run(() => prepareStartup(startedAt)));
				yield* startupTask(() => run(prepareLocalVolumes));
				const local = yield* makeLocalAgentSupervisor(host.worker);
				yield* local.start;
				yield* startBackgroundWork(provisioned, scheduler, run, standardJobs);
			});

			return Layer.effectDiscard(startup).pipe(Layer.provideMerge(standardServices));
		}),
	);

	return createApplicationHost(applicationLayer);
};

export const acquireApplication = () =>
	getProcessSingleton("__zerobyteApplication", createStandardApplication).acquire();
