import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import type { RestoreRunPayload } from "@zerobyte/contracts/agent-protocol";
import { createRestic } from "@zerobyte/core/restic/server";
import { findCommonAncestor, isPathWithin, toMessage } from "@zerobyte/core/utils";
import { logger } from "@zerobyte/core/node";
import type { ControllerCommandContext } from "../context";
import { sandboxedRestore } from "../restic/restore-sandbox";
import { resolveRepositoryConfig, resolveRestoreDestination } from "../trusted-roots";

const REPOSITORY_BASE = process.env.ZEROBYTE_REPOSITORIES_DIR || "/var/lib/zerobyte/repositories";
const RESTIC_PASS_FILE = process.env.RESTIC_PASS_FILE || "/var/lib/zerobyte/data/restic.pass";

const getBlockedRestoreTargets = () =>
	[REPOSITORY_BASE, path.dirname(RESTIC_PASS_FILE), os.tmpdir()].map((target) => path.resolve(target));

const assertAllowedRestoreTarget = (target: string) => {
	const resolvedTarget = path.resolve(target);

	for (const blockedTarget of getBlockedRestoreTargets()) {
		if (isPathWithin(blockedTarget, resolvedTarget)) {
			throw new Error(
				"Restore target path is not allowed. Restoring to this path could overwrite critical system files or application data.",
			);
		}
	}
};

const getOriginalRestoreRoot = ({ include, exclude }: RestoreRunPayload["options"]) => {
	if (!include?.length || exclude?.length || include.some((entry) => path.posix.resolve(entry) !== entry)) {
		return undefined;
	}

	const parent = findCommonAncestor(include.map((entry) => path.posix.dirname(entry)));
	return parent === "/" ? undefined : parent;
};

const resolveRestoreTarget = async (context: ControllerCommandContext, payload: RestoreRunPayload) => {
	const { target, targetRootId, options, runtime } = payload;
	if (context.builtinLocal) {
		assertAllowedRestoreTarget(target);
		return { target, repositoryConfig: payload.repositoryConfig, deps: context.resticDeps(runtime.password) };
	}

	if (!context.restore) throw new Error("Restore is not allowed on this agent");
	if (!targetRootId && target !== "/") throw new Error("Choose a restore location on this machine");

	const { sandbox, protectedPaths } = context.restore;
	const destination = targetRootId ? { rootId: targetRootId, relativePath: target } : (options.include ?? []);
	const remote = await resolveRestoreDestination(context.trustedRoots, protectedPaths, destination);
	const repositoryConfig = await resolveRepositoryConfig(context.trustedRoots, payload.repositoryConfig);
	const repositoryPath = repositoryConfig.backend === "local" ? repositoryConfig.path : undefined;
	const sftp = repositoryConfig.backend === "sftp" ? repositoryConfig : undefined;
	return {
		target: remote.target,
		originalRoot: sandbox.kind === "bubblewrap" && !targetRootId ? getOriginalRestoreRoot(options) : undefined,
		repositoryConfig,
		deps: {
			...context.resticDeps(runtime.password),
			spawnRestore: sandboxedRestore(sandbox, remote.grants, sftp, repositoryPath),
		},
	};
};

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

			const { target, originalRoot, repositoryConfig, deps } = yield* Effect.tryPromise({
				try: () => resolveRestoreTarget(context, payload),
				catch: (error) => error,
			});
			yield* Effect.try(() => abortController.signal.throwIfAborted());

			const services = yield* Effect.context<never>();
			const restic = createRestic(deps);

			yield* context.offerOutbound({ type: "restore.started", payload: restoreContext });

			const result = yield* restic.restore(repositoryConfig, payload.snapshotId, target, {
				...payload.options,
				originalRoot,
				signal: abortController.signal,
				onProgress: (progress) => {
					void Effect.runPromiseWith(services)(
						context.offerOutbound({
							type: "restore.progress",
							payload: {
								...restoreContext,
								progress,
							},
						}),
					).catch((error) => {
						logger.error(`Failed to send restore progress update: ${toMessage(error)}`);
					});
				},
			});

			yield* context.offerOutbound({
				type: "restore.completed",
				payload: {
					...restoreContext,
					result,
				},
			});
		}).pipe(
			Effect.catch((error) => {
				if (abortController.signal.aborted) {
					return context.offerOutbound({
						type: "restore.cancelled",
						payload: {
							...restoreContext,
							message: "Restore was cancelled",
						},
					});
				}

				const errorMessage = toMessage(error);

				return context.offerOutbound({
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
				context.offerOutbound({
					type: "restore.failed",
					payload: { ...restoreContext, error: error.message },
				}),
			),
		);
	}).pipe(Effect.asVoid);
};
