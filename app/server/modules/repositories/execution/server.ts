import { Effect } from "effect";
import { safeSpawn } from "@zerobyte/core/node";
import { addCommonArgs, buildEnv, buildRepoUrl, cleanupTemporaryKeys } from "@zerobyte/core/restic/server";
import { restic, resticDeps } from "~/server/core/restic";
import type { Repository } from "~/server/db/schema";
import type { ConsoleRequest, DownloadOptions } from "./operations";

export const download = (repository: Repository, snapshotRef: string, options: DownloadOptions) =>
	restic.dump(repository.config, snapshotRef, { ...options, organizationId: repository.organizationId });

const consoleError = (cause: unknown) =>
	cause instanceof Error ? cause : new Error("Restic console failed", { cause });

export const runConsole = (repository: Repository, { command, args, onStdout, onStderr, signal }: ConsoleRequest) =>
	Effect.acquireUseRelease(
		Effect.tryPromise({
			try: () => buildEnv(repository.config, repository.organizationId, resticDeps),
			catch: consoleError,
		}),
		(env) =>
			Effect.tryPromise({
				try: async () => {
					const resticArgs = ["--repo", buildRepoUrl(repository.config), command, ...(args ?? [])];
					addCommonArgs(resticArgs, env, repository.config);
					const { exitCode } = await safeSpawn({
						command: resticDeps.resticCommand ?? "restic",
						args: resticArgs,
						env,
						signal,
						onStdout,
						onStderr,
					});
					return { exitCode };
				},
				catch: consoleError,
			}),
		(env) => Effect.promise(() => cleanupTemporaryKeys(env, resticDeps)),
	);
