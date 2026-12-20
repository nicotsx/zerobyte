import { Effect, Queue } from "effect";
import {
	encodeResticFailure,
	resticDiagnostic,
	RESTIC_COMMAND_RESULT_CHUNK_SIZE,
	type ResticCommandPayload,
} from "@zerobyte/contracts/agent-protocol";
import { createRestic } from "@zerobyte/core/restic/server";
import { failOnAbort, logger } from "@zerobyte/core/node";

import type { ControllerCommandContext } from "../context";
import { resolveRepositoryConfig } from "../trusted-roots";

type CommandOptions = {
	builtinLocal: boolean;
	signal?: AbortSignal;
	onMessage?: (message: string) => void;
};

export const runResticCommand = (
	restic: ReturnType<typeof createRestic>,
	payload: Pick<ResticCommandPayload, "command" | "organizationId" | "repositoryConfig">,
	{ signal, onMessage, builtinLocal }: CommandOptions,
) => {
	const { organizationId, repositoryConfig, command } = payload;
	const options = { organizationId, signal };

	switch (command.name) {
		case "restic.init":
			return restic.init(repositoryConfig, options).pipe(
				Effect.map((result) => {
					if (result.success) return result;
					const error =
						builtinLocal && result.error
							? resticDiagnostic(result.error)
							: "Repository initialization failed on the machine";
					return { success: false, error };
				}),
			);
		case "restic.snapshots":
			return restic.snapshots(repositoryConfig, { ...options, tags: command.tags });
		case "restic.ls":
			return restic.ls(repositoryConfig, command.snapshotId, command.path, {
				...options,
				offset: command.offset,
				limit: command.limit,
			});
		case "restic.check":
			return restic.check(repositoryConfig, options);
		case "restic.forget":
			return restic.forget(repositoryConfig, command.retentionPolicy, {
				...options,
				tag: command.tag,
				dryRun: command.dryRun,
			});
		case "restic.deleteSnapshots":
			return restic.deleteSnapshots(repositoryConfig, command.snapshotIds, options);
		case "restic.tagSnapshots":
			return restic.tagSnapshots(repositoryConfig, command.snapshotIds, command.tags, options);
		case "restic.unlock":
			return restic.unlock(repositoryConfig, options);
		case "restic.repairIndex":
			return restic.repairIndex(repositoryConfig, options);
		case "restic.builtinCopy":
			return restic.copy(repositoryConfig, command.destinationConfig, {
				...options,
				tag: command.tag,
				snapshotIds: command.snapshotIds,
				customResticParams: command.customResticParams,
				onMessage,
			});
		case "restic.copy":
			return restic.copy(repositoryConfig, command.destinationConfig, {
				...options,
				tag: command.tag,
				snapshotIds: command.snapshotIds,
			});
		case "restic.stats":
			return restic.stats(repositoryConfig, options);
	}
};

export const handleResticCommand = (context: ControllerCommandContext, payload: ResticCommandPayload) => {
	return Effect.gen(function* () {
		const { commandId } = payload;

		const abortController = new AbortController();
		const { signal } = abortController;
		const resultAcks = yield* Queue.dropping<void>(1);
		const run = Effect.gen(function* () {
			const { repositoryConfig: source, command } = payload;
			if (context.builtinLocal) {
				const hasTrustedRoot = source.backend === "local" && source.trustedRootId !== undefined;
				if (hasTrustedRoot || command.name === "restic.copy") {
					return yield* Effect.fail(new Error("Expected a built-in repository"));
				}
			} else if (source.backend !== "local" || command.name === "restic.builtinCopy") {
				return yield* Effect.fail(new Error("Expected an agent repository"));
			}

			const repositoryConfig = yield* Effect.tryPromise(() =>
				resolveRepositoryConfig(context.trustedRoots, source, context.builtinLocal),
			);

			yield* Effect.try(() => signal.throwIfAborted());
			const result = yield* runResticCommand(
				createRestic(context.resticDeps(payload.runtime.password)),
				{ ...payload, repositoryConfig },
				{
					signal,
					builtinLocal: context.builtinLocal,
					onMessage: (message) => context.reportMirrorProgress?.(commandId, message),
				},
			);

			yield* Effect.try(() => signal.throwIfAborted());
			const serialized = JSON.stringify(result ?? null);
			let offset = 0;
			while (serialized.length - offset > RESTIC_COMMAND_RESULT_CHUNK_SIZE) {
				let end = offset + RESTIC_COMMAND_RESULT_CHUNK_SIZE;
				// A UTF-16 surrogate pair must travel in the same frame.
				const last = serialized.charCodeAt(end - 1);
				if (last >= 0xd800 && last <= 0xdbff) end--;

				yield* context.offerOutbound({
					type: "restic.commandResult",
					payload: { commandId, status: "chunk", data: serialized.slice(offset, end) },
				});
				yield* Queue.take(resultAcks).pipe(
					Effect.raceFirst(failOnAbort(signal, "Restic command was cancelled")),
				);
				offset = end;
			}

			yield* context.offerOutbound({
				type: "restic.commandResult",
				payload: { commandId, status: "success", data: serialized.slice(offset) },
			});
		}).pipe(
			Effect.catch((error) => {
				const failure = signal.aborted
					? { error: "Restic command was cancelled" }
					: encodeResticFailure(error, context.builtinLocal);
				if (!signal.aborted) logger.error(failure.error);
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
