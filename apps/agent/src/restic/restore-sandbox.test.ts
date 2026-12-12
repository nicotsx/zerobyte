import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { expect, test, vi } from "vitest";
import { sandboxedRestore, getRestoreSandbox, type SftpOptions } from "./restore-sandbox";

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
		vi.stubEnv("HTTPS_PROXY", "http://proxy.test");
		vi.stubEnv("no_proxy", "local.test");
		const run = sandboxedRestore({ kind: "container" }, [{ existing: secrets, subfolders: [] }]);
		const workspaces = new Set<string>();
		for (const operation of ["restore", "unlock"] as const) {
			const result = await run(operation, {
				command: "/bin/sh",
				args: [
					"-c",
					'test -z "$ZEROBYTE_TEST_AGENT_ONLY" && test "$HTTPS_PROXY" = "http://proxy.test" && test "$no_proxy" = "local.test" && test "$HOME" = "$TMPDIR" && test "$RESTIC_CACHE_DIR" = "$TMPDIR/cache" && echo "$TMPDIR"',
				],
				env: { _RUNTIME_SECRETS_DIR: secrets },
			});
			expect(result.exitCode, result.stderr).toBe(0);
			expect(result.summary.startsWith(join(secrets, "work-"))).toBe(true);
			workspaces.add(result.summary);
		}
		expect(workspaces.size).toBe(2);
	} finally {
		vi.unstubAllEnvs();
		delete process.env.ZEROBYTE_TEST_AGENT_ONLY;
		await rm(secrets, { recursive: true, force: true });
	}
});

test("native commands keep Restic outside a destination covering /usr/bin", async () => {
	const secrets = await mkdtemp(join(tmpdir(), "zerobyte-executable-"));
	try {
		// Inspect the arguments without ever mounting the host's /usr/bin.
		const run = sandboxedRestore({ kind: "bubblewrap", command: "/bin/echo" }, [
			{ existing: "/usr/bin", subfolders: [] },
		]);
		// Pinning the destination requires Linux O_PATH and procfs.
		const operation = process.platform === "linux" ? "restore" : "unlock";
		const result = await run(operation, {
			command: "/bin/sh",
			args: [],
			env: { _RUNTIME_SECRETS_DIR: secrets },
		});
		expect(result.exitCode, result.stderr).toBe(0);
		const [mounts, executable = ""] = result.summary.split(" -- ");
		if (operation === "restore") expect(mounts).toContain("--bind-fd 3 /usr/bin");
		const work = dirname(executable);
		expect(dirname(work)).toBe(secrets);
		expect(mounts).toContain(`--bind ${work} ${work} --ro-bind ${Bun.which("/bin/sh")} ${executable}`);
	} finally {
		await rm(secrets, { recursive: true, force: true });
	}
});

test("native unlock limits capabilities and exposes only the required trust files", async () => {
	const secrets = await mkdtemp(join(tmpdir(), "zerobyte-mounts-"));
	try {
		// Echo the wrapper arguments without requiring Linux namespaces.
		const argsFor = async (sftp?: SftpOptions) => {
			const run = sandboxedRestore(
				{ kind: "bubblewrap", command: "/bin/echo" },
				[{ existing: secrets, subfolders: [] }],
				sftp,
			);
			const result = await run("unlock", {
				command: "/bin/sh",
				args: [],
				env: { _RUNTIME_SECRETS_DIR: secrets },
			});
			expect(result.exitCode, result.stderr).toBe(0);
			return result.summary;
		};
		expect(await argsFor()).not.toContain("/usr/bin/ssh");
		const defaults = await argsFor({ skipHostKeyCheck: false });
		expect(defaults).toContain("--cap-drop ALL");
		expect(defaults).not.toContain("--cap-add");
		expect(defaults).toContain("--ro-bind-try /etc/pki/ca-trust /etc/pki/ca-trust");
		expect(defaults).toContain("--ro-bind-try /etc/ssh/ssh_known_hosts ");
		const ssh = join(userInfo().homedir, ".ssh");
		expect(defaults).toContain("--ro-bind-try " + join(ssh, "known_hosts") + " ");
		expect(defaults).not.toContain("--ro-bind-try " + ssh + " ");
		for (const options of [{ knownHosts: "configured", skipHostKeyCheck: false }, { skipHostKeyCheck: true }]) {
			const args = await argsFor(options);
			expect(args).toContain("/usr/bin/ssh");
			expect(args).not.toContain("known_hosts");
		}
	} finally {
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
			const repo = join(base, "repository");
			await mkdir(join(repo, "locks"), { recursive: true });
			await writeFile(join(repo, "config"), "original");
			const run = sandboxedRestore(
				bubblewrap,
				[{ existing: output, subfolders: ["new folder"] }],
				undefined,
				repo,
			);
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
			expect((await runShell('echo overwrite > "$1/config"', repo)).exitCode).not.toBe(0);
			expect((await runShell('echo lock > "$1/locks/test"', repo)).exitCode).toBe(0);
			expect(await readFile(join(repo, "config"), "utf8")).toBe("original");
			expect(await readFile(join(repo, "locks/test"), "utf8")).toBe("lock\n");
			// Restic applies ancestor metadata during original restores. These parents are disposable.
			const scratch = await runShell(
				'test ! -e "$1" && echo changed > "$1" && echo scratch > "$2/file"',
				outside,
				output,
			);
			expect(scratch.exitCode, scratch.stderr).toBe(0);
			await expect(readFile(join(output, "file"))).rejects.toMatchObject({ code: "ENOENT" });
			expect((await runShell('read value < "$1"', config)).exitCode).not.toBe(0);
			const unlocked = await run("unlock", {
				command: "/bin/sh",
				args: ["-c", 'echo unlocked > "$TMPDIR/sentinel" && echo "$TMPDIR/sentinel"'],
				env,
			});
			expect(unlocked.exitCode, unlocked.stderr).toBe(0);
			expect(unlocked.summary.startsWith(join(secrets, "work-"))).toBe(true);
			expect(await readFile(unlocked.summary, "utf8")).toBe("unlocked\n");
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
