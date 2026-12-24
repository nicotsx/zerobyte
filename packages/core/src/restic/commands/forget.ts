import { resticProcess } from "../helpers/restic-process";
import type { ResticDeps } from "../types";
import { resticForgetResponseSchema, type RetentionPolicy } from "../restic-dto";
import { safeJsonParse } from "../../utils/json";
import { addCommonArgs } from "../helpers/add-common-args";
import { buildEnv } from "../helpers/build-env";
import { buildRepoUrl } from "../helpers/build-repo-url";
import { cleanupTemporaryKeys } from "../helpers/cleanup-temporary-keys";
import type { RepositoryConfig } from "../schemas";
import { logger, safeExec } from "../../node";
import { createResticError, isResticError, type AnyResticError } from "../error";
import { toMessage } from "../../utils";
import { Data, Effect } from "effect";

class ResticForgetCommandError extends Data.TaggedError("ResticForgetCommandError")<{
	cause: unknown;
	message: string;
}> {}

export const forget = (
	config: RepositoryConfig,
	options: RetentionPolicy,
	extra: { tag: string; organizationId: string; dryRun?: boolean; signal?: AbortSignal },
	deps: ResticDeps,
) => {
	return Effect.scoped(
		Effect.gen(function* () {
			const repoUrl = yield* Effect.try(() => buildRepoUrl(config));
			const env = yield* Effect.acquireRelease(
				Effect.tryPromise(() => buildEnv(config, extra.organizationId, deps)),
				(env) => Effect.promise(() => cleanupTemporaryKeys(env, deps)),
			);
			const args: string[] = ["--repo", repoUrl, "forget", "--group-by", "tags", "--tag", extra.tag];

			if (extra.dryRun) {
				args.push("--dry-run", "--no-lock");
			}
			if (options.keepLast) {
				args.push("--keep-last", String(options.keepLast));
			}
			if (options.keepHourly) {
				args.push("--keep-hourly", String(options.keepHourly));
			}
			if (options.keepDaily) {
				args.push("--keep-daily", String(options.keepDaily));
			}
			if (options.keepWeekly) {
				args.push("--keep-weekly", String(options.keepWeekly));
			}
			if (options.keepMonthly) {
				args.push("--keep-monthly", String(options.keepMonthly));
			}
			if (options.keepYearly) {
				args.push("--keep-yearly", String(options.keepYearly));
			}
			if (options.keepWithinDuration) {
				args.push("--keep-within", options.keepWithinDuration);
			}
			if (!extra.dryRun) {
				args.push("--prune");
			}

			addCommonArgs(args, env, config);
			const res = yield* Effect.tryPromise(() =>
				safeExec({
					...resticProcess(deps),
					args,
					env,
					signal: extra.signal,
				}),
			);

			if (res.exitCode !== 0) {
				logger.error(`Restic forget failed: ${res.stderr}`);
				return yield* Effect.fail(createResticError(res.exitCode, res.stderr));
			}

			const lines = res.stdout.split("\n").filter((line) => line.trim());
			const result = extra.dryRun
				? yield* Effect.try(() => resticForgetResponseSchema.parse(safeJsonParse(lines.at(-1) ?? "[]")))
				: null;
			return { success: true, data: result };
		}).pipe(
			Effect.catch((error): Effect.Effect<never, AnyResticError | ResticForgetCommandError> => {
				if (isResticError(error)) {
					return Effect.fail(error);
				}

				return Effect.fail(
					new ResticForgetCommandError({
						cause: error,
						message: toMessage(error),
					}),
				);
			}),
		),
	);
};
