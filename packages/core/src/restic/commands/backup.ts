import fs from "node:fs/promises";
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

type BackupErrorLine = {
	message_type?: unknown;
	error?: { message?: unknown };
	during?: unknown;
	item?: unknown;
};

const isBenignRootXattrError = (line: string, sourcePath: string) => {
	let entry: BackupErrorLine;
	try {
		entry = JSON.parse(line) as BackupErrorLine;
	} catch {
		return false;
	}

	if (!entry || entry.message_type !== "error" || typeof entry.item !== "string" || !entry.item) {
		return false;
	}

	if (entry.during !== "archival" && entry.during !== "scan") {
		return false;
	}

	const message = entry.error?.message;
	if (typeof message !== "string" || !/input\/output error/i.test(message)) {
		return false;
	}

	// Match the `xattr.list <path>: input/output error` operation, not a path
	// component that happens to be named `xattr.list`.
	const operation = /(?:^|[\s:])xattr\.list\s+([\s\S]+?):\s*input\/output error/i.exec(message);
	if (!operation) {
		return false;
	}

	return (
		path.resolve(entry.item) === path.resolve(sourcePath) &&
		path.resolve(operation[1].trim()) === path.resolve(sourcePath)
	);
};

const TRAILING_READ_WARNING = /^warning:\s+at least one source file could not be read\.?$/i;

const isTrailingReadWarning = (line: string) => {
	const trimmed = line.trim();
	if (TRAILING_READ_WARNING.test(trimmed)) {
		return true;
	}
	try {
		const entry = JSON.parse(trimmed) as {
			message_type?: unknown;
			code?: unknown;
			message?: unknown;
		} | null;
		const message = entry?.message;
		return (
			entry?.message_type === "exit_error" &&
			entry?.code === 3 &&
			typeof message === "string" &&
			TRAILING_READ_WARNING.test(message.trim())
		);
	} catch {
		return false;
	}
};

const writeSelectionFile = (file: string, contents: string) =>
	Effect.tryPromise({ try: () => fs.writeFile(file, contents, { mode: 0o600 }), catch: backupError }).pipe(
		Effect.uninterruptible,
	);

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
	sourcePath: string,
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

			const { source, targets, mandatoryExclude } = yield* Effect.tryPromise({
				try: (signal) =>
					resolveBackupTargets(
						options,
						sourcePath,
						options.containmentRootPath,
						options.signal ? AbortSignal.any([options.signal, signal]) : signal,
					),
				catch: backupError,
			});

			for (const pattern of deps.defaultExcludes) {
				args.push("--exclude", pattern);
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

			const jobDir = env._RUNTIME_SECRETS_DIR!;
			if (targets.length > 0) {
				const includeFile = path.join(jobDir, "include.raw");
				yield* writeSelectionFile(includeFile, `${targets.join("\0")}\0`);
				args.push("--files-from-raw", includeFile);
			}

			const excludeFile = path.join(jobDir, "exclude.txt");
			yield* writeSelectionFile(excludeFile, [...(options.exclude ?? []), mandatoryExclude].join("\n"));
			args.push("--exclude-file", excludeFile);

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

			const benignXattrLines: string[] = [];
			const reportedLines: string[] = [];
			for (const line of stderrLines) {
				if (isBenignRootXattrError(line, sourcePath)) {
					benignXattrLines.push(line);
				} else {
					reportedLines.push(line);
				}
			}

			if (benignXattrLines.length > 0) {
				logger.debug(`Ignoring ${benignXattrLines.length} xattr.list error(s) on the root of ${sourcePath}.`);
			}

			// Restic exits 3 for read errors and may still print its generic warning line.
			// When every error is the root mount's xattr.list I/O error (for example a Windows
			// SMB share mounted at a drive root), nothing was lost and the run is a success.
			const onlyTrailingReadWarning = benignXattrLines.length > 0 && reportedLines.every(isTrailingReadWarning);
			const warningLines = onlyTrailingReadWarning ? [] : reportedLines;
			const stderrDetails = warningLines.length > 0 ? warningLines.join("\n") : null;
			const exitCode =
				res.exitCode === 3 && benignXattrLines.length > 0 && warningLines.length === 0 ? 0 : res.exitCode;
			const warningDetails = exitCode === 0 ? null : stderrDetails;

			if (options.signal?.aborted) {
				logger.warn("Restic backup was aborted by signal.");
				return { result: null, exitCode: res.exitCode, warningDetails: "Backup was stopped by the user" };
			}

			if (exitCode === 3) {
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
					exitCode,
					warningDetails,
				};
			}

			return {
				result: result.data,
				exitCode,
				warningDetails,
			};
		}),
	);
};
