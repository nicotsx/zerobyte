import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const root = join(import.meta.dir, "../../..");
const index = join(root, "apps/agent/src/index.ts");

async function stageAsset(name: string, path: string) {
	const bytes = await Bun.file(path).bytes();
	const digest = createHash("sha256").update(bytes).digest("hex");

	// Bun embeds the asset path, so it must be stable across release rebuilds.
	const directory = join(root, ".output/agent-build", digest);
	const asset = join(directory, `zerobyte-bundled-${name}.bin`);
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

const buildArgs: string[] = [];
const assets: string[] = [];
for (const arg of Bun.argv.slice(2)) {
	const bundle = /^--bundle-(restic|bwrap)=(.*)$/.exec(arg);
	if (!bundle) {
		buildArgs.push(arg);
		continue;
	}
	const [, name, path] = bundle;
	if (!name || !path) throw new Error(`Provide an executable path with --bundle-${name}=<path>`);
	assets.push("--asset=" + (await stageAsset(name, path)));
}
if (assets.length) buildArgs.push("--root=" + root, ...assets);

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
