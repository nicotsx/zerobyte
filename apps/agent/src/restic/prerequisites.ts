import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { toMessage } from "@zerobyte/core/utils";
import { Data, Effect } from "effect";
import { lt } from "semver";
import { Host } from "../host";
import { assertPrivateUpdateDirectory, type ManagedSystemd } from "../systemd-update";
import { getResticCommand } from "./deps";

export const MIN_RESTIC_VERSION = "0.18.0";

export class ResticUnavailable extends Data.TaggedError("ResticUnavailable")<{ message: string }> {}

export type ToolRuntime = { command: string; bundledDirectory?: string };
export type ResticRuntime = ToolRuntime & { version: string };

type Tool = "restic" | "bwrap";

const embeddedTool = (name: Tool) =>
	Bun.embeddedFiles.find((file) => "name" in file && file.name === `zerobyte-bundled-${name}.bin`);

async function writeTool(name: Tool, bundle: Blob, directory: string) {
	const command = join(directory, name);
	const staged = command + ".tmp";

	await rm(staged, { force: true });
	try {
		const bytes = new Uint8Array(await bundle.arrayBuffer());
		await writeFile(staged, bytes, { flag: "wx", mode: 0o700 });
		await rename(staged, command);
	} finally {
		await rm(staged, { force: true });
	}

	return { command, bundledDirectory: directory };
}

const materializeTool = (name: Tool, bundle: Blob, service?: ManagedSystemd) =>
	Effect.gen(function* () {
		if (service) {
			const installed = yield* Effect.tryPromise(async () => {
				assertPrivateUpdateDirectory(dirname(service.binary), service.directory);
				return writeTool(name, bundle, service.directory);
			}).pipe(
				Effect.uninterruptible,
				Effect.orElseSucceed(() => undefined),
			);
			if (installed) return installed;
		}

		const directory = yield* Effect.acquireRelease(
			Effect.tryPromise(() => mkdtemp(join(tmpdir(), `zerobyte-${name}-bin-`))),
			(path) => Effect.tryPromise(() => rm(path, { recursive: true, force: true })).pipe(Effect.ignore),
		);

		return yield* Effect.tryPromise(() => writeTool(name, bundle, directory)).pipe(Effect.uninterruptible);
	});

export const prepareBubblewrap = (service?: ManagedSystemd) =>
	Effect.gen(function* () {
		if (process.platform !== "linux") return;
		const bundle = embeddedTool("bwrap");
		if (!bundle) return { command: "/usr/bin/bwrap", bundledDirectory: undefined };
		// Extraction failure disables restores. Never substitute a different executable.
		return yield* materializeTool("bwrap", bundle, service).pipe(Effect.orElseSucceed(() => undefined));
	});

export const prepareRestic = (service?: ManagedSystemd) =>
	Effect.gen(function* () {
		const host = yield* Host;
		const bundle = embeddedTool("restic");

		let selection: ToolRuntime = { command: getResticCommand() };
		if (bundle && process.env.RESTIC_COMMAND === undefined) {
			selection = yield* materializeTool("restic", bundle, service).pipe(
				Effect.mapError(
					(error) =>
						new ResticUnavailable({
							message: "Could not prepare bundled Restic: " + toMessage(error.cause),
						}),
				),
			);
		}

		const { command } = selection;

		const output = yield* host.output(command, ["version"]).pipe(
			Effect.mapError((error) => {
				if (selection.bundledDirectory) {
					return new ResticUnavailable({
						message: `Cannot run bundled Restic. ${error.message}. For manual commands, use a TMPDIR that permits executing binaries, or set RESTIC_COMMAND to an installed executable.`,
					});
				}

				return new ResticUnavailable({
					message: `Cannot run Restic (${command}). Install Restic ${MIN_RESTIC_VERSION} or newer on PATH, or set RESTIC_COMMAND to its executable. See https://restic.readthedocs.io/en/stable/020_installation.html`,
				});
			}),
		);

		const version = /^restic (\d+\.\d+\.\d+)(?:\s|$)/.exec(output)?.[1];

		if (!version) {
			return yield* new ResticUnavailable({
				message: `Unrecognized Restic version. Install a stable Restic ${MIN_RESTIC_VERSION} or newer.`,
			});
		}

		if (lt(version, MIN_RESTIC_VERSION)) {
			return yield* new ResticUnavailable({
				message: `Restic ${version} is too old. Upgrade to Restic ${MIN_RESTIC_VERSION} or newer before starting the agent.`,
			});
		}

		return { ...selection, version };
	});

export const checkRestic = prepareRestic().pipe(
	Effect.map(({ version }) => version),
	Effect.scoped,
);
