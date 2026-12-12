import { Effect, Queue } from "effect";
import { RESTIC_COMMAND_RESULT_CHUNK_SIZE, type ResticCommandPayload } from "@zerobyte/contracts/agent-protocol";
import { createRestic } from "@zerobyte/core/restic/server";
import { isResticError, type ResticDeps } from "@zerobyte/core/restic";
import { logger } from "@zerobyte/core/node";

import type { ControllerCommandContext } from "../context";
import { resolveRepositoryConfig } from "../trusted-roots";

const runResticCommand = (deps: ResticDeps, payload: ResticCommandPayload, signal: AbortSignal) => {
	const restic = createRestic(deps);
	const { organizationId, repositoryConfig, command } = payload;

	switch (command.name) {
		case "restic.init":
			return restic
				.init(repositoryConfig, { organizationId })
				.pipe(
					Effect.map((result) =>
						result.success
							? result
							: { success: false, error: "Repository initialization failed on the machine" },
					),
				);
		case "restic.snapshots":
			return restic.snapshots(repositoryConfig, { organizationId, tags: command.tags, signal });
		case "restic.ls":
			return restic.ls(repositoryConfig, command.snapshotId, command.path, {
				organizationId,
				offset: command.offset,
				limit: command.limit,
			});
		case "restic.check":
			return restic.check(repositoryConfig, { organizationId, signal });
		case "restic.forget":
			return restic.forget(repositoryConfig, command.retentionPolicy, {
				organizationId,
				tag: command.tag,
				dryRun: command.dryRun,
				signal,
			});
		case "restic.deleteSnapshots":
			return restic.deleteSnapshots(repositoryConfig, command.snapshotIds, { organizationId });
		case "restic.tagSnapshots":
			return restic.tagSnapshots(repositoryConfig, command.snapshotIds, command.tags, { organizationId });
		case "restic.unlock":
			return restic.unlock(repositoryConfig, { organizationId, signal });
		case "restic.repairIndex":
			return restic.repairIndex(repositoryConfig, { organizationId, signal });
		case "restic.stats":
			return restic.stats(repositoryConfig, { organizationId });
	}
};

const toResticFailure = (error: unknown) => {
	if (isResticError(error)) {
		return { error: error.summary, resticExitCode: error.code };
	}

	return { error: "Repository operation failed on the machine" };
};

// Splitting a surrogate pair would corrupt it when the chunks are encoded separately as UTF-8.
const splitResult = (result: unknown) => {
	const serialized = JSON.stringify(result ?? null);
	const pieces: string[] = [];

	let offset = 0;
	while (offset < serialized.length) {
		let end = Math.min(offset + RESTIC_COMMAND_RESULT_CHUNK_SIZE, serialized.length);
		const lastCode = serialized.charCodeAt(end - 1);

		if (end < serialized.length && lastCode >= 0xd800 && lastCode <= 0xdbff) {
			end -= 1;
		}

		pieces.push(serialized.slice(offset, end));
		offset = end;
	}

	const data = pieces.pop() ?? "";
	return { chunks: pieces, data };
};

const whenAborted = (signal: AbortSignal) =>
	Effect.callback<never, Error>((resume) => {
		const onAbort = () => resume(Effect.fail(new Error("Restic command was cancelled")));

		if (signal.aborted) return onAbort();

		signal.addEventListener("abort", onAbort, { once: true });
		return Effect.sync(() => signal.removeEventListener("abort", onAbort));
	});

export const handleResticCommand = (context: ControllerCommandContext, payload: ResticCommandPayload) => {
	return Effect.gen(function* () {
		const { commandId } = payload;

		const abortController = new AbortController();
		const resultAcks = yield* Queue.dropping<void>(1);
		const run = Effect.gen(function* () {
			const repositoryConfig = yield* Effect.tryPromise({
				try: async () => {
					if (payload.repositoryConfig.backend !== "local") throw new Error("Expected an agent repository");
					return resolveRepositoryConfig(context.trustedRoots, payload.repositoryConfig);
				},
				catch: (error) => error,
			});

			yield* Effect.try(() => abortController.signal.throwIfAborted());
			const result = yield* runResticCommand(
				context.resticDeps(payload.runtime.password),
				{ ...payload, repositoryConfig },
				abortController.signal,
			);

			const { chunks, data } = splitResult(result);

			for (const chunk of chunks) {
				yield* context.offerOutbound({
					type: "restic.commandResult",
					payload: { commandId, status: "chunk", data: chunk },
				});
				yield* Queue.take(resultAcks).pipe(Effect.raceFirst(whenAborted(abortController.signal)));
			}

			yield* context.offerOutbound({
				type: "restic.commandResult",
				payload: { commandId, status: "success", data },
			});
		}).pipe(
			Effect.catch((error) => {
				const failure = abortController.signal.aborted
					? { error: "Restic command was cancelled" }
					: toResticFailure(error);
				if (!abortController.signal.aborted) logger.error(failure.error);
				return context.offerOutbound({
					type: "restic.commandResult",
					payload: {
						commandId,
						status: "error",
						...failure,
					},
				});
			}),
		);
		yield* context.startJob(commandId, { kind: "restic", abortController, resultAcks }, run).pipe(
			Effect.catch((error) =>
				context.offerOutbound({
					type: "restic.commandResult",
					payload: { commandId, status: "error", error: error.message },
				}),
			),
		);
	}).pipe(Effect.asVoid);
};
