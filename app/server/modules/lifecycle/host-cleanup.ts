import { Effect } from "effect";
import { logger } from "@zerobyte/core/node";
import type { Scheduler } from "../../core/scheduler";
import { awaitWorkerExit, type LocalAgentState } from "../agents/local/process";

const CLEANUP_TIMEOUT_SECONDS = 30;

export const createHostCleanup = () => {
	const worker: LocalAgentState = { localAgent: null };
	let retiring: (() => Promise<void>) | undefined;
	let pending: Promise<void> | undefined;

	// A deadline only stops the waiter. Replacement must join the same cleanup or retry a failed one.
	const ensureCleanup = () => {
		if (!retiring) return Promise.resolve();
		pending ??= retiring().finally(() => {
			pending = undefined;
		});
		return pending;
	};

	const waitForCleanup = Effect.promise(ensureCleanup).pipe(
		Effect.interruptible,
		Effect.timeoutOrElse({
			duration: `${CLEANUP_TIMEOUT_SECONDS} seconds`,
			orElse: () =>
				Effect.die(new Error(`Host cleanup is still pending after ${CLEANUP_TIMEOUT_SECONDS} seconds`)),
		}),
	);

	const cleanup = (scheduler: Scheduler, unmount: () => Promise<void>) =>
		Effect.suspend(() => {
			retiring = async () => {
				await awaitWorkerExit(worker);
				await scheduler.drain();
				await unmount();
				retiring = undefined;
			};
			if (!worker.localAgent) return waitForCleanup;

			void ensureCleanup().catch((error) => logger.error("Deferred host cleanup failed", error));
			return Effect.void;
		});

	return { worker, waitForCleanup, cleanup };
};
