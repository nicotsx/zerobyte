import { addCommonArgs } from "../helpers/add-common-args";
import { buildEnv } from "../helpers/build-env";
import { buildRepoUrl } from "../helpers/build-repo-url";
import { cleanupTemporaryKeys } from "../helpers/cleanup-temporary-keys";
import { keyAdd } from "./key-add";
import type { RepositoryConfig } from "../schemas";
import { logger, safeExec } from "../../node";
import type { ResticDeps } from "../types";
import { Data, Effect } from "effect";
import { isResticError } from "../error";
import { toMessage } from "../../utils";

class ResticInitCommandError extends Data.TaggedError("ResticInitCommandError")<{
	cause: unknown;
	message: string;
}> {}

type InitOptions = { organizationId: string; timeoutMs?: number; signal?: AbortSignal };

const addDefaultKey = async (config: RepositoryConfig, options: InitOptions, deps: ResticDeps) => {
	if (deps?.hostname) {
		const keyResult = await Effect.runPromise(keyAdd(config, { ...options, host: deps.hostname }, deps));

		if (!keyResult.success) {
			logger.warn(`Repository initialized but failed to add key with hostname: ${keyResult.error}`);
		}
	}
};

export const init = (config: RepositoryConfig, options: InitOptions, deps: ResticDeps) => {
	return Effect.tryPromise({
		try: async () => {
			const repoUrl = buildRepoUrl(config);

			logger.info(`Initializing restic repository at ${repoUrl}...`);

			const env = await buildEnv(config, options.organizationId, deps);

			const args = ["init", "--repo", repoUrl];
			addCommonArgs(args, env, config);

			const res = await safeExec({
				command: deps.resticCommand ?? "restic",
				args,
				env,
				signal: options.signal,
				timeout: options?.timeoutMs ?? 60000,
			});
			await cleanupTemporaryKeys(env, deps);

			if (res.exitCode !== 0) {
				logger.error(`Restic init failed: ${res.stderr}`);
				return { success: false, error: res.stderr };
			}

			logger.info(`Restic repository initialized: ${repoUrl}`);

			const key = addDefaultKey(config, options, deps).catch(() => {
				logger.warn("Repository initialized but failed to add the hostname key");
			});
			// Keep cancellable jobs registered until the key process exits.
			if (options.signal) await key;

			return { success: true, error: null };
		},
		catch: (error) => {
			if (isResticError(error)) {
				return error;
			}

			return new ResticInitCommandError({
				cause: error,
				message: toMessage(error),
			});
		},
	});
};
