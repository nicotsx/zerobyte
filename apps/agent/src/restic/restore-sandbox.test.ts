import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { sandboxedRestore, getRestoreSandbox } from "./restore-sandbox";

const bubblewrap = { kind: "bubblewrap", command: process.env.AGENT_BUNDLED_BWRAP ?? "/usr/bin/bwrap" } as const;

test("refuses to launch without a private workspace or restore grants", async () => {
	await expect(
		sandboxedRestore(bubblewrap, [])("restore", {
			command: "restic",
			args: [],
		}),
	).rejects.toThrow("sandbox");
});

test("container restores and unlocks use private workspaces without the agent environment", async () => {
	const secrets = await mkdtemp(join(tmpdir(), "zerobyte-container-"));
	try {
		process.env.ZEROBYTE_TEST_AGENT_ONLY = "private";
		const run = sandboxedRestore({ kind: "container" }, [{ existing: secrets, subfolders: [] }]);
		const workspaces = new Set<string>();
		for (const operation of ["restore", "unlock"] as const) {
			const result = await run(operation, {
				command: "/bin/sh",
				args: [
					"-c",
					'test -z "$ZEROBYTE_TEST_AGENT_ONLY" && test "$HOME" = "$TMPDIR" && test "$RESTIC_CACHE_DIR" = "$TMPDIR/cache" && echo "$TMPDIR"',
				],
				env: { _RUNTIME_SECRETS_DIR: secrets },
			});
			expect(result.exitCode, result.stderr).toBe(0);
			expect(result.summary.startsWith(join(secrets, "work-"))).toBe(true);
			workspaces.add(result.summary);
		}
		expect(workspaces.size).toBe(2);
	} finally {
		delete process.env.ZEROBYTE_TEST_AGENT_ONLY;
		await rm(secrets, { recursive: true, force: true });
	}
});

test.skipIf(getRestoreSandbox(bubblewrap.command)?.kind !== "bubblewrap")(
	"Bubblewrap confines writes and keeps agent state out of the restore process",
	async () => {
		const base = await realpath(await mkdtemp(join(tmpdir(), "zerobyte-isolation-")));
		const secrets = join(base, "secrets");
		const output = join(base, "target");
		const outside = join(base, "unrelated");
		const config = join(base, "config");
		try {
			await Promise.all([
				mkdir(secrets),
				mkdir(output),
				writeFile(outside, "original"),
				writeFile(config, "private\n"),
			]);
			process.env.ZEROBYTE_TEST_AGENT_ONLY = "private";
			const run = sandboxedRestore(bubblewrap, [{ existing: output, subfolders: ["new folder"] }]);
			const env = { _RUNTIME_SECRETS_DIR: secrets };
			const folder = join(output, "new folder");
			const runShell = (script: string, ...paths: string[]) =>
				run("restore", { command: "/bin/sh", args: ["-c", script, "test", ...paths], env });
			const result = await runShell(
				'test -z "$ZEROBYTE_TEST_AGENT_ONLY" && echo scratch > "$TMPDIR/cache-test" && echo restored > "$1/file"',
				folder,
			);
			expect(result.exitCode, result.stderr).toBe(0);
			expect(await readFile(join(folder, "file"), "utf8")).toBe("restored\n");
			// Restic applies ancestor metadata during original restores. These parents are disposable.
			const scratch = await runShell(
				'test ! -e "$1" && echo changed > "$1" && echo scratch > "$2/file"',
				outside,
				output,
			);
			expect(scratch.exitCode, scratch.stderr).toBe(0);
			await expect(readFile(join(output, "file"))).rejects.toMatchObject({ code: "ENOENT" });
			expect((await runShell('read value < "$1"', config)).exitCode).not.toBe(0);
			const unlock = await run("unlock", {
				command: "/bin/sh",
				args: ["-c", 'echo changed > "$1/file"', "test", folder],
				env,
			});
			expect(unlock.exitCode).not.toBe(0);
			expect(await readFile(join(folder, "file"), "utf8")).toBe("restored\n");
			expect(await readFile(outside, "utf8")).toBe("original");
		} finally {
			delete process.env.ZEROBYTE_TEST_AGENT_ONLY;
			await rm(base, { recursive: true, force: true });
		}
	},
);
