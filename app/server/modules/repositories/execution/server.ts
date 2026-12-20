import { Effect } from "effect";
import { safeSpawn } from "@zerobyte/core/node";
import { addCommonArgs, buildEnv, buildRepoUrl, cleanupTemporaryKeys } from "@zerobyte/core/restic/server";
import { restic, resticDeps } from "~/server/core/restic";
import type { Repository } from "~/server/db/schema";
import type { RepositoryExecution } from "./operations";

export const serverExecution = (repository: Repository): RepositoryExecution => {
	const { config, organizationId } = repository;
	return {
		init: () => restic.init(config, { organizationId }),
		snapshots: (options = {}) => restic.snapshots(config, { ...options, organizationId }),
		ls: (snapshotId, path, offset, limit) => restic.ls(config, snapshotId, path, { organizationId, offset, limit }),
		check: (signal) => restic.check(config, { organizationId, signal }),
		forget: (policy, options) => restic.forget(config, policy, { ...options, organizationId }),
		deleteSnapshots: (snapshotIds) => restic.deleteSnapshots(config, snapshotIds, { organizationId }),
		tagSnapshots: (snapshotIds, tags) => restic.tagSnapshots(config, snapshotIds, tags, { organizationId }),
		unlock: (signal) => restic.unlock(config, { organizationId, signal }),
		repairIndex: (signal) => restic.repairIndex(config, { organizationId, signal }),
		stats: () => restic.stats(config, { organizationId }),
		copy: (destination, options) => restic.copy(config, destination.config, { ...options, organizationId }),
	};
};

export type DownloadOptions = { path: string; archive?: false };
export const download = (repository: Repository, snapshotRef: string, options: DownloadOptions) =>
	restic.dump(repository.config, snapshotRef, { ...options, organizationId: repository.organizationId });

export type ConsoleRequest = {
	command: string;
	args?: string[];
	onStdout: (line: string) => void;
	onStderr: (line: string) => void;
	signal?: AbortSignal;
};

export const runConsole = (repository: Repository, { command, args, onStdout, onStderr, signal }: ConsoleRequest) =>
	Effect.acquireUseRelease(
		Effect.tryPromise({
			try: () => buildEnv(repository.config, repository.organizationId, resticDeps),
			catch: (error) => error,
		}),
		(env) =>
			Effect.tryPromise({
				try: async () => {
					const resticArgs = ["--repo", buildRepoUrl(repository.config), command, ...(args ?? [])];
					addCommonArgs(resticArgs, env, repository.config);
					const { exitCode } = await safeSpawn({
						command: "restic",
						args: resticArgs,
						env,
						signal,
						onStdout,
						onStderr,
					});
					return { exitCode };
				},
				catch: (error) => error,
			}),
		(env) => Effect.promise(() => cleanupTemporaryKeys(env, resticDeps)),
	);
