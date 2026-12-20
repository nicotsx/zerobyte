import type { ChildProcess } from "node:child_process";
import { Cause, Effect, Exit, Fiber, Latch, Scope, Semaphore } from "effect";
import { logger } from "@zerobyte/core/node";
import { toMessage } from "../../../utils/errors";
import { LOCAL_AGENT_ID } from "../constants";
import { AgentConnections } from "../controller/layer";
import { scopedAgentListener } from "../controller/listener";
import type { AgentController } from "../controller/registry";
import { listenForLocalAgent } from "./listener";
import { spawnLocalAgentProcess, stopLocalAgentProcess, waitForLocalAgentExit } from "./process";

type LocalController = Pick<AgentController, "waitForReady">;
type Supervisor = { fiber: Fiber.Fiber<void, Error>; ready: Latch.Latch };

const waitForConnection = (controller: LocalController) =>
	controller.waitForReady(LOCAL_AGENT_ID, "10 seconds").pipe(
		Effect.filterOrFail(Boolean, () => new Error("Local agent did not become ready before startup")),
		Effect.asVoid,
	);

const waitForStartup = (fiber: Supervisor["fiber"], ready: Effect.Effect<void, Error>) =>
	Effect.raceFirst(
		ready,
		Fiber.await(fiber).pipe(
			Effect.flatMap((exit) => {
				if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) return Effect.failCause(exit.cause);
				return Effect.fail(new Error("Local agent startup was interrupted by shutdown"));
			}),
		),
	);

export const makeLocalAgentSupervisor = Effect.gen(function* () {
	const controller = yield* AgentConnections;
	const scope = yield* Scope.fork(yield* Effect.scope);
	const transition = Semaphore.makeUnsafe(1).withPermits(1);

	const worker: { localAgent: ChildProcess | null } = { localAgent: null };
	let supervisor: Supervisor | undefined;

	const runWorker = (url: string, ready: Latch.Latch) =>
		Effect.scoped(
			Effect.gen(function* () {
				const child = yield* spawnLocalAgentProcess(worker, url);
				yield* Effect.raceFirst(
					waitForConnection(controller),
					child.exited.pipe(
						Effect.andThen(Effect.fail(new Error("Local agent exited before becoming ready"))),
					),
				);

				yield* ready.open;
				yield* child.exited;
			}),
		);

	const stopWorker = Effect.gen(function* () {
		if (!worker.localAgent) return;

		yield* stopLocalAgentProcess(worker.localAgent);
		worker.localAgent = null;
	});

	const stop = Effect.gen(function* () {
		if (supervisor) {
			const { fiber } = supervisor;
			const completed = fiber.pollUnsafe();
			yield* Fiber.interrupt(fiber);
			const result = yield* Fiber.await(fiber);
			supervisor = undefined;

			if (completed === undefined && Exit.isFailure(result) && !Cause.hasInterruptsOnly(result.cause)) {
				return yield* Effect.failCause(result.cause);
			}
		}

		yield* stopWorker;
	});

	const handleRestartFailure = (cause: Cause.Cause<Error>) =>
		Effect.gen(function* () {
			if (Cause.hasInterruptsOnly(cause)) return yield* Effect.failCause(cause);

			yield* logger.effect.error(`Failed to restart local agent: ${toMessage(Cause.squash(cause))}`);
			if (worker.localAgent) yield* waitForLocalAgentExit(worker.localAgent);
			yield* stopWorker;
		});

	const supervise = (ready: Latch.Latch) =>
		Effect.gen(function* () {
			const listener = yield* scopedAgentListener(() => listenForLocalAgent(controller));
			yield* Effect.addFinalizer(() => controller.disconnect(LOCAL_AGENT_ID));

			yield* runWorker(listener.url, ready);

			const restart = Effect.gen(function* () {
				yield* ready.close;
				yield* Effect.sleep(1_000);
				yield* runWorker(listener.url, ready);
			});

			yield* Effect.forever(restart.pipe(Effect.catchCause(handleRestartFailure)));
		}).pipe(Effect.scoped);

	const start = Effect.gen(function* () {
		if (supervisor && supervisor.fiber.pollUnsafe() === undefined) {
			const { fiber, ready } = supervisor;
			const child = worker.localAgent;
			if (!child || child.exitCode !== null || child.signalCode !== null) yield* ready.close;

			return waitForStartup(fiber, ready.isOpen() ? waitForConnection(controller) : ready.await);
		}

		yield* stop;

		const ready = yield* Latch.make();
		const fiber = yield* Effect.forkIn(supervise(ready), scope, { startImmediately: true });
		supervisor = { fiber, ready };

		return waitForStartup(fiber, ready.await);
	});

	const stopLocal = transition(stop);
	yield* Effect.addFinalizer(() => stopLocal.pipe(Effect.orDie));

	return { start: transition(start).pipe(Effect.flatten), stop: stopLocal };
});
