import { progressReporter } from "./progress";
import { Effect } from "effect";
import type { RestoreRunPayload } from "@zerobyte/contracts/agent-protocol";
import { createRestic } from "@zerobyte/core/restic/server";
import { toMessage } from "@zerobyte/core/utils";
import { logger } from "@zerobyte/core/node";
import type { ControllerCommandContext } from "../context";

export const handleRestoreRunCommand = (context: ControllerCommandContext, payload: RestoreRunPayload) => {
	return Effect.gen(function* () {
		const restoreContext = {
			restoreId: payload.restoreId,
			organizationId: payload.organizationId,
			repositoryId: payload.repositoryId,
			snapshotId: payload.snapshotId,
		};

		const abortController = new AbortController();
		const run = Effect.gen(function* () {
			logger.info(`Starting restore ${payload.restoreId} for snapshot ${payload.snapshotId}`);

			const resolveTarget = context.resolveRestoreTarget;
			if (!resolveTarget) return yield* Effect.fail(new Error("Restore is not allowed on this agent"));
			const { target, originalRoot, repositoryConfig, deps } = yield* Effect.tryPromise({
				try: () => resolveTarget(payload, context.resticDeps(payload.runtime.password)),
				catch: (error) => error,
			});
			yield* Effect.try(() => abortController.signal.throwIfAborted());

			const report = yield* progressReporter(context);
			const restic = createRestic(deps);

			yield* context.send({ type: "restore.started", payload: restoreContext });

			const result = yield* restic.restore(repositoryConfig, payload.snapshotId, target, {
				...payload.options,
				originalRoot,
				signal: abortController.signal,
				onProgress: (progress) => {
					report({
						type: "restore.progress",
						payload: {
							...restoreContext,
							progress,
						},
					});
				},
			});

			yield* context.send({
				type: "restore.completed",
				payload: {
					...restoreContext,
					result,
				},
			});
		}).pipe(
			Effect.catch((error) => {
				if (abortController.signal.aborted) {
					return context.send({
						type: "restore.cancelled",
						payload: {
							...restoreContext,
							message: "Restore was cancelled",
						},
					});
				}

				const errorMessage = toMessage(error);

				return context.send({
					type: "restore.failed",
					payload: {
						...restoreContext,
						error: errorMessage,
						errorDetails: errorMessage,
					},
				});
			}),
		);

		yield* context.startJob(payload.restoreId, { kind: "restore", abortController }, run).pipe(
			Effect.catch((error) =>
				context.send({
					type: "restore.failed",
					payload: { ...restoreContext, error: error.message },
				}),
			),
		);
	}).pipe(Effect.asVoid);
};
