import { builtinAgent, remoteAgent } from "./environment";
import { AGENT_PROTOCOL_VERSION, restoreSandboxIssues } from "@zerobyte/contracts/agent-protocol";
import { basename, resolve } from "node:path";
import { logger } from "@zerobyte/core/node";
import { Command, InvalidArgumentError } from "commander";
import { Cause, Clock, Console, Data, Effect, Exit } from "effect";
import { runAgent } from "./agent";
import { promptConnectionCode, readConnectionCodeFromStdin } from "./connection-code";
import { readConfiguration, writeConfiguration } from "./config";
import { enrollMachine, parseControllerUrl } from "./enrollment";
import { addFolders, allowRepositoryFolders, allowRestoreFolders, chooseFolders, listFolders } from "./folders";
import * as fs from "./fs";
import { HostLive, Host } from "./host";
import { getRestoreSandbox } from "./restic/restore-sandbox";
import { checkRestic, MIN_RESTIC_VERSION, prepareBubblewrap, prepareRestic } from "./restic/prerequisites";
import { loadStartupConfiguration } from "./startup";
import { controlService, defaultServicePaths, installSystemService, SERVICE_CONFIG, showLogs } from "./system-service";

import { currentAgentVersion, detectManagedSystemd, SYSTEMD_UPDATE_EXIT_CODE } from "./systemd-update";

const GRACEFUL_SHUTDOWN_TIMEOUT_MS = 5_000;

class UsageError extends Data.TaggedError("UsageError")<{ message: string }> {}

const runCommand = async <A, E>(program: Effect.Effect<A, E, Host>) => {
	const exit = await Effect.runPromiseExit(Effect.provide(program, HostLive));

	if (Exit.isFailure(exit)) {
		const failure = Cause.squash(exit.cause);

		logger.error(failure instanceof Error ? failure.message : String(failure));
		process.exitCode = 1;
	}
};

const requireServiceHost = Effect.suspend(() => {
	if (process.platform !== "linux")
		return new UsageError({ message: "System service installation supports Linux only" });
	if (process.getuid?.() !== 0)
		return new UsageError({ message: "Run zerobyte-agent install as root (for example, with sudo)" });

	if (basename(process.execPath) === "bun") {
		return new UsageError({ message: "System service installation requires a compiled zerobyte-agent executable" });
	}

	return Effect.void;
});

const waitForShutdown = (parent?: NodeJS.ReadStream) =>
	Effect.callback<void>((resume) => {
		const stop = () => resume(Effect.void);

		process.once("SIGINT", stop);
		process.once("SIGTERM", stop);

		parent?.once("end", stop);
		parent?.resume();

		return Effect.sync(() => {
			process.off("SIGINT", stop);
			process.off("SIGTERM", stop);
			parent?.off("end", stop);
		});
	});

const program = new Command()
	.name("zerobyte-agent")
	.description(`Zerobyte backup agent (requires Restic ${MIN_RESTIC_VERSION} or newer)`)
	.version(process.env.ZEROBYTE_AGENT_VERSION ?? "dev");

program.command("update-build", { hidden: true }).action(() => {
	const version = currentAgentVersion();
	if (!version) throw new Error("Expected a release build");
	process.stdout.write(`${version} ${AGENT_PROTOCOL_VERSION}\n`);
});

program
	.command("run")
	.description("Run in the foreground (used by the system service)")
	.option("--config <file>", "Agent configuration file", SERVICE_CONFIG)
	.option("--allow-insecure", "Allow enrollment through an insecure HTTP controller")
	.action(async (options: { config: string; allowInsecure?: boolean }) => {
		const builtinLocal = process.env.ZEROBYTE_BUILTIN_LOCAL_AGENT === "1";

		await runCommand(
			Effect.gen(function* () {
				const startupStartedAt = yield* Clock.monotonicTimeNanos;
				const managedService = builtinLocal ? undefined : detectManagedSystemd(options.config);
				const restic = yield* prepareRestic(managedService);
				const configuration = yield* loadStartupConfiguration(options.config, options.allowInsecure);

				if (!builtinLocal && new URL(configuration.controllerUrl).protocol === "ws:") {
					yield* logger.effect.warn(
						"Insecure HTTP connection to controller: credentials and controller traffic are sent without TLS. Use HTTPS/WSS to secure this connection.",
					);
				}

				const bubblewrap =
					!builtinLocal && configuration.roots.some((root) => root.allowRestore)
						? yield* prepareBubblewrap(managedService)
						: undefined;
				yield* Effect.raceFirst(
					runAgent({
						bubblewrap,
						configuration,
						restic,
						environment: builtinLocal ? builtinAgent : remoteAgent,
						managedService: managedService && { ...managedService, startupStartedAt },
					}).pipe(
						Effect.tap((committed) =>
							Effect.sync(() => {
								if (committed) process.exitCode = SYSTEMD_UPDATE_EXIT_CODE;
							}),
						),
					),
					waitForShutdown(builtinLocal ? process.stdin : undefined),
				).pipe(
					Effect.ensuring(
						Effect.sync(() => {
							setTimeout(() => process.exit(), GRACEFUL_SHUTDOWN_TIMEOUT_MS);
						}),
					),
				);
			}).pipe(Effect.scoped),
		);
	});

program
	.command("install")
	.description("Install or upgrade the Linux systemd service")
	.option("--controller <url>", "HTTPS controller URL (required on first install; updates the address on upgrade)")
	.option("--prompt-code", "Prompt for a connection code to enroll or reconnect, preserving existing folders")
	.option("--code-stdin", "Read the connection code from standard input")
	.option("--root <folders...>", "Optional folders for unattended setup")
	.option("--allow-insecure", "Allow an insecure HTTP controller")
	.action(
		(options: {
			controller?: string;
			promptCode?: boolean;
			codeStdin?: boolean;
			root?: string[];
			allowInsecure?: boolean;
		}) =>
			runCommand(
				Effect.gen(function* () {
					yield* requireServiceHost;
					if (options.promptCode && options.codeStdin) {
						return yield* new UsageError({ message: "Choose either --prompt-code or --code-stdin" });
					}

					let controller: URL | undefined;
					if (options.controller) {
						controller = yield* parseControllerUrl(options.controller, options.allowInsecure);
					}

					let requestCode: (() => Promise<string>) | undefined;
					if (options.promptCode) requestCode = promptConnectionCode;
					else if (options.codeStdin) requestCode = readConnectionCodeFromStdin;

					yield* installSystemService({
						controller,
						requestCode,
						roots: options.root ?? [],
						sourceBinary: process.execPath,
						paths: defaultServicePaths,
					});

					yield* Console.log(
						"Zerobyte agent installed and running in the background. Choose folders: sudo zerobyte-agent folders add. Logs: sudo zerobyte-agent logs",
					);
				}),
			),
	);

program
	.command("enroll")
	.description("Enroll this machine without installing a service, for manual runs")
	.requiredOption("--controller <url>", "HTTPS URL of the Zerobyte controller")
	.requiredOption("--config <file>", "Where to save the agent configuration")
	.option("--code-stdin", "Read the connection code from standard input instead of prompting")
	.option("--root <folders...>", "Folders to share (can be repeated)")
	.option("--allow-insecure", "Allow an insecure HTTP controller")
	.action(
		(options: {
			controller: string;
			config: string;
			codeStdin?: boolean;
			root?: string[];
			allowInsecure?: boolean;
		}) =>
			runCommand(
				Effect.gen(function* () {
					if (yield* fs.exists(options.config)) {
						return yield* new UsageError({
							message: `This machine already has an agent configuration at ${resolve(options.config)}. For an installed agent, use install --prompt-code to replace its credential and preserve its folders.`,
						});
					}

					yield* checkRestic;

					const controller = yield* parseControllerUrl(options.controller, options.allowInsecure);
					const code = yield* Effect.tryPromise({
						try: () => (options.codeStdin ? readConnectionCodeFromStdin() : promptConnectionCode()),
						catch: (error) =>
							new UsageError({ message: error instanceof Error ? error.message : String(error) }),
					});
					const configuration = yield* enrollMachine(controller, code, options.root ?? []);

					yield* writeConfiguration(options.config, configuration);
					yield* Console.log(
						`Machine enrolled. Start it with: zerobyte-agent run --config ${options.config}`,
					);
				}),
			),
	);

program
	.command("check")
	.description("Check Restic and remote restore support without enrolling or connecting")
	.action(() =>
		runCommand(
			Effect.gen(function* () {
				const version = yield* checkRestic;
				yield* Console.log(`Restic ${version}: ready`);
				const bubblewrap = yield* prepareBubblewrap();
				if (bubblewrap?.bundledDirectory) {
					const host = yield* Host;
					const output = yield* host
						.output(bubblewrap.command, ["--version"])
						.pipe(Effect.orElseSucceed(() => ""));
					yield* Console.log(
						output
							? `${output.replace(/^bubblewrap /, "Bubblewrap ")}: bundled`
							: "Bundled Bubblewrap unavailable",
					);
				}
				const sandbox = getRestoreSandbox(bubblewrap?.command);
				if (sandbox.kind !== "unavailable") {
					yield* Console.log(`Remote restore isolation: ${sandbox.kind}`);
					return;
				}

				const summary = bubblewrap?.bundledDirectory
					? "The temporary Bubblewrap probe failed."
					: "Remote restore check failed.";
				yield* Console.log(`${summary} ${restoreSandboxIssues[sandbox.issue]}`);
				if (sandbox.detail) yield* Console.log(sandbox.detail);
				if (bubblewrap?.bundledDirectory && sandbox.issue === "execution") {
					yield* Console.log("Retry with TMPDIR set to a directory that allows execution.");
				}
				yield* Console.log("Backups remain available. Check the running agent in Settings → Machines.");
			}).pipe(Effect.scoped),
		),
	);

for (const action of ["start", "stop", "restart", "status"] as const) {
	program
		.command(action)
		.description(
			action === "status"
				? "Show background agent status"
				: `${action[0]!.toUpperCase()}${action.slice(1)} the background agent`,
		)
		.action(() => runCommand(controlService(action)));
}

program
	.command("logs")
	.description("Show recent agent logs")
	.option("-f, --follow", "Stream logs until Ctrl+C", false)
	.option(
		"-n, --lines <count>",
		"Number of recent lines",
		(value: string) => {
			const lines = Number(value);
			if (!/^\d+$/.test(value) || !Number.isSafeInteger(lines) || lines < 1) {
				throw new InvalidArgumentError("Enter a positive whole number.");
			}

			return lines;
		},
		30,
	)
	.action((options: { lines: number; follow: boolean }) => runCommand(showLogs(options)));

const folders = program.command("folders").description("Choose folders this machine shares with Zerobyte");

folders
	.command("add")
	.description("Browse and select folders to share")
	.option("--config <file>", "Agent configuration file", SERVICE_CONFIG)
	.action((options: { config: string }) =>
		runCommand(
			Effect.gen(function* () {
				yield* readConfiguration(options.config);

				const selected = yield* chooseFolders("Choose folders to back up with Zerobyte");
				if (!selected.length) return;

				const added = yield* addFolders(options.config, selected);
				if (!added.length) return yield* Console.log("These folders are already shared.");

				yield* Console.log(`Added ${added.length} folder${added.length === 1 ? "" : "s"}.`);

				if (resolve(options.config) === SERVICE_CONFIG) yield* controlService("restart");
				else yield* Console.log("Restart your agent to share the new folders.");
			}),
		),
	);

for (const [command, access, permission, grant] of [
	["allow-restore", "restores", "allowRestore", allowRestoreFolders],
	["allow-repository", "repository storage", "allowRepository", allowRepositoryFolders],
] as const) {
	folders
		.command(command)
		.description(`Allow ${access} in selected folders on this machine`)
		.argument("[paths...]", "Folders to share. Omit to open the folder picker.")
		.option("--config <file>", "Agent configuration file", SERVICE_CONFIG)
		.action((paths: string[], options: { config: string }) =>
			runCommand(
				Effect.gen(function* () {
					if (process.env.ZEROBYTE_AGENT_ROOTS !== undefined) {
						return yield* new UsageError({
							message: `This agent uses ZEROBYTE_AGENT_ROOTS. Set "${permission}": true on a root in your deployment configuration, give it write access, and restart the agent.`,
						});
					}

					yield* readConfiguration(options.config);
					const selected = paths.length
						? paths.map((path) => resolve(path))
						: yield* chooseFolders(`Choose folders for ${access}`);
					if (!selected.length) return;

					const changed = yield* grant(options.config, selected);
					const message = changed.length
						? `Allowed ${access} in ${changed.length} folder${changed.length === 1 ? "" : "s"}.`
						: `These folders already allow ${access}.`;
					yield* Console.log(message);

					if (resolve(options.config) === SERVICE_CONFIG) yield* controlService("restart");
					else yield* Console.log("Restart your agent to apply the new permissions.");
				}),
			),
		);
}
folders
	.command("list")
	.description("Show shared folders")
	.option("--config <file>", "Agent configuration file", SERVICE_CONFIG)
	.action((options: { config: string }) =>
		runCommand(
			Effect.flatMap(listFolders(options.config), (roots) =>
				Console.log(
					roots.length
						? roots
								.map((root) => {
									const permissions = [
										root.allowBackup && "backup",
										root.allowRestore && "restore",
										root.allowRepository && "repository",
									]
										.filter(Boolean)
										.join(", ");
									return `${root.label}  ${root.path}  [${permissions || "blocked"}]`;
								})
								.join("\n")
						: "No folders shared yet. Run sudo zerobyte-agent folders add.",
				),
			),
		),
	);

if (import.meta.main) await program.parseAsync(process.argv);
