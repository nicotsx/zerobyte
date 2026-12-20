import { Cause, Deferred, Effect, Exit, Fiber, Latch, Scope, Semaphore } from "effect";
import { logger } from "@zerobyte/core/node";
import { toMessage } from "../../../utils/errors";
import { LOCAL_AGENT_ID } from "../constants";
import { AgentState } from "../helpers/runtime-state";
import { scopedAgentListener } from "../controller/listener";
import type { AgentController } from "../controller/registry";
import { listenForLocalAgent } from "./listener";
import {
	type LocalAgentState,
	spawnLocalAgentProcess,
	stopLocalAgentProcess,
	waitForLocalAgentExit,
	waitForLocalAgentTeardown,
} from "./process";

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

export const makeLocalAgentSupervisor = (worker: LocalAgentState) =>
	Effect.gen(function* () {
		const { controller } = yield* AgentState;
		const scope = yield* Scope.fork(yield* Effect.scope);
		const transition = Semaphore.makeUnsafe(1).withPermits(1);

		let supervisor: Supervisor | undefined;
		let retireWorker: Effect.Effect<void> | undefined;

		const runWorker = (url: string, ready: Latch.Latch) =>
			Effect.scoped(
				Effect.gen(function* () {
					yield* Effect.addFinalizer(() => controller.disconnect(LOCAL_AGENT_ID));
					const child = yield* spawnLocalAgentProcess(worker, url);
					const stopRequested = yield* Deferred.make<void>();
					retireWorker = yield* Effect.cached(
						Deferred.succeed(stopRequested, undefined).pipe(
							Effect.andThen(waitForLocalAgentTeardown(child.process)),
						),
					);
					yield* Effect.addFinalizer(() =>
						Effect.sync(() => {
							retireWorker = undefined;
						}),
					);

					yield* Effect.raceFirst(
						waitForConnection(controller),
						child.exited.pipe(
							Effect.andThen(Effect.fail(new Error("Local agent exited before becoming ready"))),
						),
					);

					yield* ready.open;
					yield* Effect.raceFirst(child.exited, Deferred.await(stopRequested));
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
				const listener = yield* scopedAgentListener(() => listenForLocalAgent(controller, () => retireWorker));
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
