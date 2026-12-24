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
import { safeJsonParse, toMessage } from "../../utils";
import { z } from "zod";

const snapshotId = z.string().regex(/^[a-f0-9]{64}$/);
const changedSnapshot = z.object({
	message_type: z.literal("changed"),
	old_snapshot_id: snapshotId,
	new_snapshot_id: snapshotId,
});

class ResticTagSnapshotsCommandError extends Data.TaggedError("ResticTagSnapshotsCommandError")<{
	cause: unknown;
	message: string;
}> {}

export const tagSnapshots = (
	config: RepositoryConfig,
	snapshotIds: string[],
	tags: { add?: string[]; remove?: string[]; set?: string[] },
	options: { signal?: AbortSignal; organizationId: string },
	deps: ResticDeps,
) => {
	return Effect.tryPromise({
		try: async () => {
			if (snapshotIds.length === 0) {
				throw new Error("No snapshot IDs provided for tagging.");
			}

			const repoUrl = buildRepoUrl(config);
			const env = await buildEnv(config, options.organizationId, deps);

			const args: string[] = ["--repo", repoUrl, "tag"];

			if (tags.add) {
				for (const tag of tags.add) {
					args.push("--add", tag);
				}
			}

			if (tags.remove) {
				for (const tag of tags.remove) {
					args.push("--remove", tag);
				}
			}

			if (tags.set) {
				for (const tag of tags.set) {
					args.push("--set", tag);
				}
			}

			addCommonArgs(args, env, config);
			args.push("--", ...snapshotIds);

			const res = await safeExec({ ...resticProcess(deps), args, env, signal: options.signal });
			await cleanupTemporaryKeys(env, deps);

			if (res.exitCode !== 0) {
				logger.error(`Restic snapshot tagging failed: ${res.stderr}`);
				throw createResticError(res.exitCode, res.stderr);
			}

			const changes: Record<string, string> = {};
			for (const line of res.stdout.split("\n")) {
				const entry = changedSnapshot.safeParse(safeJsonParse<unknown>(line));
				if (entry.success) changes[entry.data.old_snapshot_id] = entry.data.new_snapshot_id;
			}
			return { success: true, changes };
		},

		catch: (error) => {
			if (isResticError(error)) {
				return error;
			}

			return new ResticTagSnapshotsCommandError({
				cause: error,
				message: toMessage(error),
			});
		},
	});
};
