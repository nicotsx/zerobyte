import { resticProcess } from "../helpers/restic-process";
import { Data, Effect } from "effect";
import { logger, safeExec } from "../../node";
import { createResticError, isResticError } from "../error";
import { addCommonArgs } from "../helpers/add-common-args";
import { buildEnv } from "../helpers/build-env";
import { buildRepoUrl } from "../helpers/build-repo-url";
import { cleanupTemporaryKeys } from "../helpers/cleanup-temporary-keys";
import type { RepositoryConfig } from "../schemas";
import type { ResticDeps } from "../types";
import { toMessage } from "../../utils";

class ResticRepairIndexCommandError extends Data.TaggedError("ResticRepairIndexCommandError")<{
	cause: unknown;
	message: string;
}> {}

export const repairIndex = (
	config: RepositoryConfig,
	options: { signal?: AbortSignal; organizationId: string },
	deps: ResticDeps,
) => {
	return Effect.tryPromise({
		try: async () => {
			const repoUrl = buildRepoUrl(config);
			const env = await buildEnv(config, options.organizationId, deps);

			const args = ["repair", "index", "--repo", repoUrl];
			addCommonArgs(args, env, config);

			const res = await safeExec({
				...resticProcess(deps),
				args,
				env,
				signal: options.signal,
			});
			await cleanupTemporaryKeys(env, deps);

			if (options.signal?.aborted) {
				logger.warn("Restic repair index was aborted by signal.");
				return { success: false, message: "Operation aborted", output: "" };
			}

			const { stdout, stderr } = res;

			if (res.exitCode !== 0) {
				logger.error(`Restic repair index failed: ${stderr}`);
				throw createResticError(res.exitCode, stderr);
			}

			logger.info(`Restic repair index completed for repository: ${repoUrl}`);
			return {
				success: true,
				output: stdout,
				message: "Index repaired successfully",
			};
		},
		catch: (error) => {
			if (isResticError(error)) {
				return error;
			}

			return new ResticRepairIndexCommandError({
				cause: error,
				message: toMessage(error),
			});
		},
	});
};
