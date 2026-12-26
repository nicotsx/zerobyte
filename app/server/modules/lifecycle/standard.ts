import { Effect, Layer, Scope } from "effect";
import { Scheduler } from "../../core/scheduler";
import type { DeploymentPolicy } from "../../execution/deployment-policy";
import { deploymentLayer } from "../../execution/planner";
import { standardJobs } from "../../jobs/standard";
import { createApplicationHost } from "../../runtime/application";
import { bindApplicationContext } from "../../runtime/application-context";
import { agentsService } from "../agents/agents.service";
import { agentConnectionsLayer } from "../agents/controller/layer";
import { awaitWorkerExit, type LocalAgentState } from "../agents/local/process";
import { makeLocalAgentSupervisor } from "../agents/local/supervisor";
import { localStorageDiscoveryLayer } from "../system/storage-discovery/local";
import { prepareLocalVolumes, unmountLocalVolumes } from "../volumes/volume-host/lifecycle";
import { localVolumeHostLayer } from "../volumes/volume-host/local";
import { runMigrations } from "./migrations";
import { createHostCleanup } from "./host-cleanup";
import { initializeDatabase, startBackgroundWork, startupTask } from "./shared";
import { prepareStartup } from "./startup";

const prepareStandardDatabase = async () => {
	await agentsService.ensureLocalAgent();
	await runMigrations("standard");
};

export const createStandardApplication = (policy: DeploymentPolicy["Service"]) => {
	const worker: LocalAgentState = { localAgent: null };
	const standardServices = Layer.mergeAll(
		agentConnectionsLayer,
		localVolumeHostLayer,
		localStorageDiscoveryLayer,
	).pipe(Layer.provideMerge(deploymentLayer(policy)));
	const host = createHostCleanup();
	const applicationLayer = Layer.unwrap(
		Effect.gen(function* () {
			yield* host.waitForCleanup;
			const startedAt = yield* initializeDatabase(prepareStandardDatabase);
			const hostScope = yield* Effect.scope;

			const startup = Effect.gen(function* () {
				const run = bindApplicationContext(yield* Effect.context<Layer.Success<typeof standardServices>>());
				const scheduler = new Scheduler();
				yield* Scope.addFinalizer(
					hostScope,
					host.cleanup(
						async () => {
							await awaitWorkerExit(worker);
							await scheduler.drain();
							await run(unmountLocalVolumes);
						},
						() => worker.localAgent !== null,
					),
				);

				const provisioned = yield* startupTask(() => run(() => prepareStartup(startedAt)));
				yield* startupTask(() => run(prepareLocalVolumes));
				const local = yield* makeLocalAgentSupervisor(worker);
				yield* local.start;
				yield* startBackgroundWork(provisioned, scheduler, run, standardJobs);
			});

			return Layer.effectDiscard(startup).pipe(Layer.provideMerge(standardServices));
		}),
	);

	return createApplicationHost(applicationLayer);
};
