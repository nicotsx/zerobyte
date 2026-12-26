import { Effect, Layer, Scope } from "effect";
import { Scheduler } from "../../core/scheduler";
import type { DeploymentPolicy } from "../../execution/deployment-policy";
import { deploymentLayer } from "../../execution/planner";
import { sharedJobs } from "../../jobs/shared";
import { createApplicationHost } from "../../runtime/application";
import { bindApplicationContext } from "../../runtime/application-context";
import { agentConnectionsLayer } from "../agents/controller/layer";
import { controllerStorageDiscoveryLayer } from "../system/storage-discovery/controller";
import { prepareControllerDatabase } from "./controller-preflight";
import { createHostCleanup } from "./host-cleanup";
import { initializeDatabase, startBackgroundWork, startupTask } from "./shared";
import { prepareStartup } from "./startup";

export const createControllerApplication = (policy: DeploymentPolicy["Service"]) => {
	const services = Layer.merge(agentConnectionsLayer, controllerStorageDiscoveryLayer).pipe(
		Layer.provideMerge(deploymentLayer(policy)),
	);
	const host = createHostCleanup();
	const applicationLayer = Layer.unwrap(
		Effect.gen(function* () {
			yield* host.waitForCleanup;
			const startedAt = yield* initializeDatabase(() => prepareControllerDatabase(policy));
			const hostScope = yield* Effect.scope;

			const startup = Effect.gen(function* () {
				const run = bindApplicationContext(yield* Effect.context<Layer.Success<typeof services>>());
				const scheduler = new Scheduler();
				yield* Scope.addFinalizer(
					hostScope,
					host.cleanup(() => scheduler.drain()),
				);

				const provisioned = yield* startupTask(() => run(() => prepareStartup(startedAt)));
				yield* startBackgroundWork(provisioned, scheduler, run, sharedJobs);
			});

			return Layer.effectDiscard(startup).pipe(Layer.provideMerge(services));
		}),
	);
	return createApplicationHost(applicationLayer);
};
