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

export type ResticRuntime = { command: string; version: string; bundledDirectory?: string };

const bundledResticIO = <A>(operation: () => Promise<A>) =>
	Effect.tryPromise({
		try: operation,
		catch: (cause) => new ResticUnavailable({ message: "Could not prepare bundled Restic: " + toMessage(cause) }),
	});

async function writeBundledRestic(bundle: Blob, directory: string) {
	const command = join(directory, "restic");
	const staged = join(directory, "restic.tmp");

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

const materializeBundledRestic = (bundle: Blob, service?: ManagedSystemd) =>
	Effect.gen(function* () {
		if (service) {
			const installed = yield* bundledResticIO(async () => {
				assertPrivateUpdateDirectory(dirname(service.binary), service.directory);
				return writeBundledRestic(bundle, service.directory);
			}).pipe(
				Effect.uninterruptible,
				Effect.orElseSucceed(() => undefined),
			);
			if (installed) return installed;
		}

		const directory = yield* Effect.acquireRelease(
			bundledResticIO(() => mkdtemp(join(tmpdir(), "zerobyte-restic-bin-"))),
			(path) => bundledResticIO(() => rm(path, { recursive: true, force: true })).pipe(Effect.ignore),
		);

		return yield* bundledResticIO(() => writeBundledRestic(bundle, directory)).pipe(Effect.uninterruptible);
	});

export const prepareRestic = (service?: ManagedSystemd) =>
	Effect.gen(function* () {
		const host = yield* Host;
		const bundle = Bun.embeddedFiles.find((file) => "name" in file && file.name === "zerobyte-bundled-restic.bin");

		let selection: Omit<ResticRuntime, "version"> = { command: getResticCommand() };
		if (bundle && process.env.RESTIC_COMMAND === undefined) {
			selection = yield* materializeBundledRestic(bundle, service);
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
