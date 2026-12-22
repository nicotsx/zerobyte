import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Data, Effect } from "effect";
import type { CompressionMode, RepositoryConfig } from "../schemas";
import { type ResticBackupProgressDto, resticBackupOutputSchema, resticBackupProgressSchema } from "../restic-dto";
import { addCommonArgs } from "../helpers/add-common-args";
import { resolveBackupTargets } from "../backup-selection";
import { buildEnv } from "../helpers/build-env";
import { buildRepoUrl } from "../helpers/build-repo-url";
import { cleanupTemporaryKeys } from "../helpers/cleanup-temporary-keys";
import { validateCustomResticParams } from "../helpers/validate-custom-params";
import { createResticError, isResticError } from "../error";
import type { SafeSpawnParamsLines, SpawnResult } from "../../node/spawn";
import { logger, safeSpawn } from "../../node";
import type { ResticDeps } from "../types";
import { toMessage } from "../../utils";

class ResticBackupCommandError extends Data.TaggedError("ResticBackupCommandError")<{
	cause: unknown;
	message: string;
}> {}

const backupError = (cause: unknown) =>
	isResticError(cause) ? cause : new ResticBackupCommandError({ cause, message: toMessage(cause) });

const writeSelectionFile = (prefix: string, filename: string, contents: string) =>
	Effect.gen(function* () {
		const dir = yield* Effect.acquireRelease(
			Effect.tryPromise({ try: () => fs.mkdtemp(path.join(os.tmpdir(), prefix)), catch: backupError }),
			(dir) => Effect.promise(() => fs.rm(dir, { recursive: true, force: true }).catch(() => {})),
		);
		const file = path.join(dir, filename);
		yield* Effect.tryPromise({ try: () => fs.writeFile(file, contents), catch: backupError }).pipe(
			Effect.uninterruptible,
		);
		return file;
	});

const spawnBackup = (params: SafeSpawnParamsLines) =>
	Effect.callback<SpawnResult, ReturnType<typeof backupError>>((resume, signal) => {
		const run = async () =>
			safeSpawn({ ...params, signal: params.signal ? AbortSignal.any([params.signal, signal]) : signal });
		const completion = run().then(
			(result) => resume(Effect.succeed(result)),
			(error) => resume(Effect.fail(backupError(error))),
		);
		return Effect.promise(() => completion);
	});

export const backup = (
	config: RepositoryConfig,
	source: string,
	options: {
		organizationId: string;
		exclude?: string[];
		excludeIfPresent?: string[];
		containmentRootPath?: string;
		includePaths?: string[] | null;
		includePatterns?: string[] | null;
		tags?: string[];
		oneFileSystem?: boolean;
		compressionMode?: CompressionMode;
		signal?: AbortSignal;
		onProgress?: (progress: ResticBackupProgressDto) => void;
		customResticParams?: string[];
	},
	deps: ResticDeps,
) => {
	return Effect.scoped(
		Effect.gen(function* () {
			const repoUrl = yield* Effect.try({ try: () => buildRepoUrl(config), catch: backupError });

			const args: string[] = ["--repo", repoUrl, "backup", "--compression", options.compressionMode ?? "auto"];

			if (options.oneFileSystem) {
				args.push("--one-file-system");
			}

			if (deps.hostname) {
				args.push("--host", deps.hostname);
			}

			if (options.tags && options.tags.length > 0) {
				for (const tag of options.tags) {
					args.push("--tag", tag);
				}
			}

			const { targets, mandatoryExcludes } = yield* Effect.tryPromise({
				try: (signal) =>
					resolveBackupTargets(
						options,
						source,
						options.containmentRootPath,
						options.signal ? AbortSignal.any([options.signal, signal]) : signal,
					),
				catch: backupError,
			});

			if (targets.length > 0) {
				const rawIncludeFile = yield* writeSelectionFile(
					"zerobyte-restic-include-raw-",
					"include.raw",
					`${targets.join("\0")}\0`,
				);
				args.push("--files-from-raw", rawIncludeFile);
			}

			for (const pattern of mandatoryExcludes) {
				args.push("--iexclude", pattern);
			}

			for (const pattern of deps.defaultExcludes) {
				args.push("--exclude", pattern);
			}

			if (options.exclude?.length) {
				const excludeFile = yield* writeSelectionFile(
					"zerobyte-restic-exclude-",
					"exclude.txt",
					options.exclude.join("\n"),
				);
				args.push("--exclude-file", excludeFile);
			}

			if (options.excludeIfPresent?.length) {
				for (const filename of options.excludeIfPresent) {
					args.push("--exclude-if-present", filename);
				}
			}

			if (options.customResticParams?.length) {
				const validationError = validateCustomResticParams(options.customResticParams);
				if (validationError) {
					return yield* Effect.fail(backupError(new Error(`Invalid customResticParams: ${validationError}`)));
				}
				for (const param of options.customResticParams) {
					const tokens = param.trim().split(/\s+/).filter(Boolean);
					args.push(...tokens);
				}
			}

			const env = yield* Effect.acquireRelease(
				Effect.tryPromise({ try: () => buildEnv(config, options.organizationId, deps), catch: backupError }),
				(env) => Effect.promise(() => cleanupTemporaryKeys(env, deps)),
			);
			addCommonArgs(args, env, config);

			if (targets.length === 0) {
				args.push("--", source);
			}

			const stderrLines: string[] = [];
			const resticProgressFps = process.env.RESTIC_PROGRESS_FPS ?? "1";

			logger.debug(`Executing: restic ${args.join(" ")}`);
			const res = yield* spawnBackup({
				command: deps.resticCommand ?? "restic",
				args,
				env: { ...env, RESTIC_PROGRESS_FPS: resticProgressFps },
				priority: "background",
				signal: options.signal,
				onStdout: (data) => {
					if (!options.onProgress) {
						return;
					}

					try {
						const jsonData = JSON.parse(data);
						if (jsonData.message_type !== "status") {
							return;
						}

						const progressResult = resticBackupProgressSchema.safeParse(jsonData);
						if (progressResult.success) {
							options.onProgress(progressResult.data);
						} else {
							logger.error(progressResult.error.message);
						}
					} catch {
						// Ignore JSON parse errors for non-JSON lines
					}
				},
				onStderr: (error) => {
					const line = error.trim();
					if (line.length > 0) {
						stderrLines.push(line);
						logger.error(`restic stderr: ${line}`);
					}
				},
			});

			const stderrDetails = stderrLines.length > 0 ? stderrLines.join("\n") : null;
			const warningDetails = res.exitCode === 0 ? null : stderrDetails;

			if (options.signal?.aborted) {
				logger.warn("Restic backup was aborted by signal.");
				return { result: null, exitCode: res.exitCode, warningDetails: "Backup was stopped by the user" };
			}

			if (res.exitCode === 3) {
				logger.error(`Restic backup encountered read errors: ${res.error}`);
			}

			if (res.exitCode !== 0 && res.exitCode !== 3) {
				logger.error(`Restic backup failed: ${res.error}`);
				logger.error(`Command executed: restic ${args.join(" ")}`);

				return yield* Effect.fail(createResticError(res.exitCode, stderrDetails || res.stderr || res.error));
			}

			const lastLine = res.summary.trim();
			let summaryLine: unknown = {};
			try {
				summaryLine = JSON.parse(lastLine ?? "{}");
			} catch {
				logger.warn("Failed to parse restic backup output JSON summary.", lastLine);
				summaryLine = {};
			}

			logger.debug(`Restic backup output last line: ${JSON.stringify(summaryLine)}`);
			const result = resticBackupOutputSchema.safeParse(summaryLine);

			if (!result.success) {
				logger.error(`Restic backup output validation failed: ${result.error.message}`);
				return {
					result: null,
					exitCode: res.exitCode,
					warningDetails,
				};
			}

			return {
				result: result.data,
				exitCode: res.exitCode,
				warningDetails,
			};
		}),
	);
};
