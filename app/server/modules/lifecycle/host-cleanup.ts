import { Effect } from "effect";
import { logger } from "@zerobyte/core/node";

const CLEANUP_TIMEOUT_SECONDS = 30;

export const createHostCleanup = () => {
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

	const cleanup = (retire: () => Promise<void>, defer?: () => boolean) =>
		Effect.suspend(() => {
			retiring = async () => {
				await retire();
				retiring = undefined;
			};
			if (!defer?.()) return waitForCleanup;

			void ensureCleanup().catch((error) => logger.error("Deferred host cleanup failed", error));
			return Effect.void;
		});

	return { waitForCleanup, cleanup };
};
