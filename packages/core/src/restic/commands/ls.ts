import { resticProcess } from "../helpers/restic-process";
import { lsNodeSchema, lsSnapshotInfoSchema, type ResticLsResult } from "../snapshot-schemas";
import type { z } from "zod";
import { addCommonArgs } from "../helpers/add-common-args";
import { buildEnv } from "../helpers/build-env";
import { buildRepoUrl } from "../helpers/build-repo-url";
import { cleanupTemporaryKeys } from "../helpers/cleanup-temporary-keys";
import type { RepositoryConfig } from "../schemas";
import { logger, safeSpawn } from "../../node";
import { createResticError, isResticError } from "../error";
import type { ResticDeps } from "../types";
import { Data, Effect } from "effect";
import { toMessage } from "../../utils";

class ResticLsCommandError extends Data.TaggedError("ResticLsCommandError")<{
	cause: unknown;
	message: string;
}> {}

type LsNode = z.infer<typeof lsNodeSchema>;
type LsSnapshotInfo = z.infer<typeof lsSnapshotInfoSchema>;

export const ls = (
	config: RepositoryConfig,
	snapshotId: string,
	path: string | undefined,
	options: { signal?: AbortSignal; organizationId: string; offset?: number; limit?: number },
	deps: ResticDeps,
) => {
	return Effect.tryPromise({
		try: async () => {
			const repoUrl = buildRepoUrl(config);
			const env = await buildEnv(config, options.organizationId, deps);

			const args: string[] = ["--repo", repoUrl, "ls", "--long"];

			addCommonArgs(args, env, config);
			args.push("--", snapshotId);

			if (path) {
				args.push(path);
			}

			let snapshot: LsSnapshotInfo | null = null;
			const nodes: LsNode[] = [];
			let totalNodes = 0;
			let isFirstLine = true;
			let hasMore = false;

			const offset = Math.max(options?.offset ?? 0, 0);
			const limit = Math.min(Math.max(options?.limit ?? 500, 1), 500);

			logger.debug(`Running restic ls with args: ${args.join(" ")}`);

			const res = await safeSpawn({
				...resticProcess(deps),
				args,
				env,
				signal: options.signal,
				onStdout: (line) => {
					const trimmedLine = line.trim();
					if (!trimmedLine) {
						return;
					}

					try {
						const data = JSON.parse(trimmedLine);

						if (isFirstLine) {
							isFirstLine = false;
							const snapshotValidation = lsSnapshotInfoSchema.safeParse(data);
							if (snapshotValidation.success) {
								snapshot = snapshotValidation.data;
							}
							return;
						}

						const nodeValidation = lsNodeSchema.safeParse(data);
						if (!nodeValidation.success) {
							logger.warn(`Skipping invalid node: ${nodeValidation.error.message}`);
							return;
						}

						if (totalNodes >= offset && totalNodes < offset + limit) {
							nodes.push(nodeValidation.data);
						}
						totalNodes++;

						if (totalNodes >= offset + limit + 1) {
							hasMore = true;
						}
					} catch {
						return;
					}
				},
			});

			await cleanupTemporaryKeys(env, deps);

			if (res.exitCode !== 0) {
				logger.error(`Restic ls failed: ${res.error}`);
				throw createResticError(res.exitCode, res.stderr || res.error);
			}

			if (totalNodes > offset + limit) {
				hasMore = true;
			}

			return {
				snapshot,
				nodes,
				pagination: {
					offset,
					limit,
					total: totalNodes,
					hasMore,
				},
			} as ResticLsResult;
		},
		catch: (error) => {
			if (isResticError(error)) {
				return error;
			}

			return new ResticLsCommandError({
				cause: error,
				message: toMessage(error),
			});
		},
	});
};
