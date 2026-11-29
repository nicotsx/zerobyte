import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const root = join(import.meta.dir, "../../..");
const index = join(root, "apps/agent/src/index.ts");

async function stageResticAsset(restic: string) {
	const bytes = await Bun.file(restic).bytes();
	const digest = createHash("sha256").update(bytes).digest("hex");

	// Bun embeds the asset path, so it must be stable across release rebuilds.
	const directory = join(root, ".output/agent-build", digest);
	const asset = join(directory, "zerobyte-bundled-restic.bin");
	const staging = join(directory, randomUUID() + ".tmp");
	await mkdir(directory, { recursive: true });

	try {
		await writeFile(staging, bytes, { flag: "wx" });
		await rename(staging, asset);
	} finally {
		await rm(staging, { force: true });
	}

	return asset;
}

const bundleOption = "--bundle-restic=";
const args = Bun.argv.slice(2);
const bundle = args.find((arg) => arg.startsWith(bundleOption))?.slice(bundleOption.length);
if (bundle === "") throw new Error("Provide a Restic executable path with --bundle-restic=<path>");

const buildArgs = args.filter((arg) => !arg.startsWith(bundleOption));
if (bundle) {
	const asset = await stageResticAsset(bundle);
	buildArgs.push("--root=" + root, "--asset=" + asset);
}

const child = Bun.spawn(
	[
		process.execPath,
		"build",
		index,
		"--compile",
		"--no-compile-autoload-dotenv",
		"--no-compile-autoload-bunfig",
		"--env",
		"ZEROBYTE_AGENT_VERSION*",
		...buildArgs,
	],
	{ stdout: "inherit", stderr: "inherit" },
);
process.exitCode = await child.exited;
