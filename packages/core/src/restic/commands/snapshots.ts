import { resticProcess } from "../helpers/restic-process";
import { snapshotInfoSchema } from "../snapshot-schemas";
import { addCommonArgs } from "../helpers/add-common-args";
import { buildEnv } from "../helpers/build-env";
import { buildRepoUrl } from "../helpers/build-repo-url";
import { cleanupTemporaryKeys } from "../helpers/cleanup-temporary-keys";
import type { RepositoryConfig } from "../schemas";
import { logger, safeSpawn } from "../../node";
import type { ResticDeps } from "../types";
import { Data, Effect } from "effect";
import { toMessage } from "../../utils";
import { isResticError } from "../error";

class ResticSnapshotsCommandError extends Data.TaggedError("ResticSnapshotsCommandError")<{
	cause: unknown;
	message: string;
}> {}

export const snapshots = (
	config: RepositoryConfig,
	options: { tags?: string[]; organizationId: string; signal?: AbortSignal },
	deps: ResticDeps,
) => {
	return Effect.tryPromise({
		try: async () => {
			const { tags, organizationId, signal } = options;

			const repoUrl = buildRepoUrl(config);
			const env = await buildEnv(config, organizationId, deps);
			try {
				const args = ["--repo", repoUrl, "snapshots"];

				if (tags && tags.length > 0) {
					for (const tag of tags) {
						args.push("--tag", tag);
					}
				}

				addCommonArgs(args, env, config);

				const stdoutLines: string[] = [];
				const res = await safeSpawn({
					...resticProcess(deps),
					args,
					env,
					signal,
					onStdout: (line) => {
						stdoutLines.push(line);
					},
				});

				if (res.exitCode !== 0) {
					const errorMessage = res.stderr || res.error;
					logger.error(`Restic snapshots retrieval failed: ${errorMessage}`);
					throw new Error(`Restic snapshots retrieval failed: ${errorMessage}`);
				}

				const result = snapshotInfoSchema.array().safeParse(JSON.parse(stdoutLines.join("\n")));

				if (!result.success) {
					logger.error(`Restic snapshots output validation failed: ${result.error.message}`);
					throw new Error(`Restic snapshots output validation failed: ${result.error.message}`);
				}

				return result.data;
			} finally {
				await cleanupTemporaryKeys(env, deps);
			}
		},

		catch: (error) => {
			if (isResticError(error)) {
				return error;
			}

			return new ResticSnapshotsCommandError({
				cause: error,
				message: toMessage(error),
			});
		},
	});
};
