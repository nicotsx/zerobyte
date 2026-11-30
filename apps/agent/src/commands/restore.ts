import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import type { RestoreRunPayload } from "@zerobyte/contracts/agent-protocol";
import { createRestic } from "@zerobyte/core/restic/server";
import type { ResticDeps } from "@zerobyte/core/restic";
import { isPathWithin, toMessage } from "@zerobyte/core/utils";
import { logger } from "@zerobyte/core/node";
import type { ControllerCommandContext } from "../context";
import { isInsideRoot, resolveCanonicalPath, resolveRestorePath } from "../trusted-roots";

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

const resolveRestoreTarget = async (
	context: ControllerCommandContext,
	payload: RestoreRunPayload,
	deps: ResticDeps,
) => {
	const { target, targetRootId, options } = payload;
	if (context.builtinLocal) {
		assertAllowedRestoreTarget(target);
		return target;
	}

	if (![...context.trustedRoots.values()].some((root) => root.descriptor.canRestore)) {
		throw new Error("Restore is not allowed on this agent");
	}

	const protectedPaths = [os.tmpdir(), path.dirname(deps.resticPassFile), ...deps.defaultExcludes];
	const blockedPaths = (
		await Promise.all(
			protectedPaths.map(async (entry) => {
				const blocked = path.resolve(entry);
				return [blocked, await resolveCanonicalPath(blocked)];
			}),
		)
	).flat();
	const assertAllowed = (candidate: string, canonical: string) => {
		const overlaps = blockedPaths.some((blocked) =>
			[candidate, canonical].some((entry) => isInsideRoot(blocked, entry) || isInsideRoot(entry, blocked)),
		);
		if (overlaps) throw new Error("Restore target path overlaps a protected location");
	};

	if (targetRootId) {
		const canonical = await resolveRestorePath(context.trustedRoots, target, targetRootId);
		assertAllowed(canonical, canonical);
		return canonical;
	}

	if (target !== "/" || !options.include?.length) {
		throw new Error("Choose a restore location on this machine");
	}

	for (const entry of options.include) {
		const canonical = await resolveRestorePath(context.trustedRoots, entry);
		assertAllowed(path.resolve(entry), canonical);
	}

	return target;
};

export const handleRestoreRunCommand = (context: ControllerCommandContext, payload: RestoreRunPayload) => {
	return Effect.gen(function* () {
		const restoreContext = {
			restoreId: payload.restoreId,
			organizationId: payload.organizationId,
			repositoryId: payload.repositoryId,
			snapshotId: payload.snapshotId,
		};

		const existing = yield* context.getRunningJob(payload.restoreId);
		if (existing) {
			yield* context.offerOutbound({
				type: "restore.failed",
				payload: {
					...restoreContext,
					error: "Restore job is already running",
				},
			});
			return;
		}

		const abortController = new AbortController();
		const run = Effect.gen(function* () {
			logger.info(`Starting restore ${payload.restoreId} for snapshot ${payload.snapshotId}`);

			const deps = context.resticDeps(payload.runtime.password);
			const target = yield* Effect.tryPromise({
				try: () => resolveRestoreTarget(context, payload, deps),
				catch: (error) => error,
			});
			yield* Effect.try(() => abortController.signal.throwIfAborted());

			const services = yield* Effect.context<never>();
			const restic = createRestic(deps);

			yield* context.offerOutbound({ type: "restore.started", payload: restoreContext });

			const result = yield* restic.restore(payload.repositoryConfig, payload.snapshotId, target, {
				...payload.options,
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
