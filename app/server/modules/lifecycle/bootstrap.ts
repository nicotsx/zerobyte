import { startRepositoryInitialization } from "../repositories/initialize-pending";
import { Effect, Layer, Scope } from "effect";
import { createApplicationHost } from "../../runtime/application";
import { getProcessSingleton } from "../../utils/process-singleton";
import { AgentState, withAgentRuntime } from "../agents/helpers/runtime-state";
import { createHostCleanup } from "./host-cleanup";
import { Scheduler } from "../../core/scheduler";
import { runDbMigrations } from "../../db/db";
import { agentsService } from "../agents/agents.service";
import { agentConnectionsLayer } from "../agents/controller/layer";
import { makeLocalAgentSupervisor } from "../agents/local/supervisor";
import { runMigrations } from "./migrations";
import { activateScheduledJobs, prepareStartup } from "./startup";

const startupTask = <A>(run: () => Promise<A>) =>
	Effect.tryPromise({ try: run, catch: (error) => (error instanceof Error ? error : new Error(String(error))) });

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
				const scheduler = new Scheduler();
				yield* Scope.addFinalizer(hostScope, host.cleanup(scheduler));

				const provisioned = yield* startupTask(() => withAgentRuntime(agents, () => prepareStartup(startedAt)));

				const local = yield* makeLocalAgentSupervisor(host.worker);
				yield* local.start;
				yield* startRepositoryInitialization(agents.controller, provisioned);

				yield* Effect.addFinalizer(() => Effect.sync(() => scheduler.stop()));
				yield* startupTask(() => withAgentRuntime(agents, () => activateScheduledJobs(scheduler)));
			});

			return Layer.effectDiscard(startup).pipe(Layer.provideMerge(agentConnectionsLayer));
		}),
	);

	return createApplicationHost(applicationLayer);
};

export const acquireApplication = () => getProcessSingleton("__zerobyteApplication", createApplication).acquire();
