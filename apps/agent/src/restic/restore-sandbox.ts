import { spawnSync } from "node:child_process";
import { closeSync, constants, existsSync, openSync } from "node:fs";
import { mkdir, mkdtemp, open, readlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { safeSpawn } from "@zerobyte/core/node";
import type { ResticDeps } from "@zerobyte/core/restic";

// O_PATH is not exposed by node:fs on Linux x64 or arm64.
const O_PATH = 0x200000;
export type RestoreSandbox = { kind: "container" } | { kind: "bubblewrap"; command: string };

const readOnly = (path: string) => ["--ro-bind-try", path, path];

const baseArgs = [
	"--die-with-parent",
	"--new-session",
	"--unshare-pid",
	"--unshare-ipc",
	"--unshare-uts",
	// Keep networking for repositories and a disposable root for restored ancestor metadata.
	"--chdir",
	"/",
	"--dev",
	"/dev",
	...["/lib", "/lib64", "/usr/lib", "/usr/lib64", "/etc/ld.so.cache"].flatMap(readOnly),
];

export const getRestoreSandbox = (command: string | undefined): RestoreSandbox | undefined => {
	if (process.platform !== "linux") return;
	// Only the agent image installs this marker. Never infer a deployment from cgroups or a failed probe.
	if (existsSync("/usr/share/zerobyte-agent/container")) return { kind: "container" };
	if (!command || !existsSync(command)) return;

	let fd: number | undefined;
	try {
		fd = openSync("/usr/bin/true", O_PATH);
		const probe = spawnSync(command, [...baseArgs, "--ro-bind-fd", "3", "/probe", "--", "/probe"], {
			env: {},
			stdio: ["ignore", "ignore", "ignore", fd],
			timeout: 3000,
		});
		if (probe.status === 0) return { kind: "bubblewrap", command };
	} catch {
		// An unavailable sandbox must not prevent backups from starting.
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
};

export type RestoreGrant = { existing: string; subfolders: string[] };

// Pass the verified inode to Bubblewrap, so it does not have to resolve the path again.
const pin = async (path: string, handles: FileHandle[]) => {
	const file = await open(path, O_PATH | constants.O_NOFOLLOW);
	handles.push(file);
	const fd = `/proc/self/fd/${file.fd}`;
	const stat = await file.stat();
	if ((!stat.isDirectory() && !stat.isFile()) || (await readlink(fd)) !== path) {
		throw new Error("Restore destination changed while preparing the sandbox");
	}
	return file;
};

const pinDestination = async ({ existing, subfolders }: RestoreGrant, handles: FileHandle[]) => {
	let path = existing;
	let file = await pin(path, handles);
	for (const folder of subfolders) {
		try {
			await mkdir(join(`/proc/self/fd/${file.fd}`, folder), { mode: 0o700 });
		} catch (error) {
			// Retries and overlapping selections can share previously created parents.
			if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
		}
		path = join(path, folder);
		file = await pin(path, handles);
	}
	return { path, fd: file.fd };
};

export const sandboxedRestore =
	(sandbox: RestoreSandbox, grants: RestoreGrant[]): NonNullable<ResticDeps["spawnRestore"]> =>
	async (operation, { command, args, env, ...options }) => {
		const secrets = env?._RUNTIME_SECRETS_DIR;
		if (!secrets || !grants.length) throw new Error("Missing restore sandbox workspace or destination");
		const executable = Bun.which(command, { PATH: env.PATH });
		if (!executable) throw new Error("Cannot locate Restic for the restore sandbox");

		// Both deployments use the per-command secrets scope for cleanup.
		const work = await mkdtemp(join(secrets, "work-"));
		const spawnOptions = {
			...options,
			inheritEnv: false,
			env: { ...env, HOME: work, TMPDIR: work, RESTIC_CACHE_DIR: join(work, "cache") },
		};
		if (sandbox.kind === "container") {
			return safeSpawn({ ...spawnOptions, command: executable, args });
		}

		const mounts = [
			...baseArgs,
			"--ro-bind",
			executable,
			"/usr/bin/restic",
			"--ro-bind",
			secrets,
			secrets,
			"--bind",
			work,
			work,
			...["/etc/hosts", "/etc/resolv.conf", "/etc/nsswitch.conf", "/etc/passwd", "/etc/ssl/certs"].flatMap(
				readOnly,
			),
		];
		if (env._SFTP_SSH_ARGS) mounts.push("--ro-bind", "/usr/bin/ssh", "/usr/bin/ssh");

		const handles: FileHandle[] = [];
		const extraFds: number[] = [];
		try {
			// Stale-lock recovery only needs the repository and its private workspace.
			for (const grant of operation === "restore" ? grants : []) {
				options.signal?.throwIfAborted();
				const { path, fd } = await pinDestination(grant, handles);
				mounts.push("--bind-fd", String(3 + extraFds.length), path);
				extraFds.push(fd);
			}
			const result = await safeSpawn({
				...spawnOptions,
				command: sandbox.command,
				args: [...mounts, "--", "/usr/bin/restic", ...args],
				extraFds,
			});
			if (result.exitCode === -1 || result.stderr?.startsWith("bwrap:")) {
				throw new Error("Could not start the restore sandbox. Check Bubblewrap and Linux namespace support.");
			}
			return result;
		} finally {
			await Promise.all(handles.map((file) => file.close()));
		}
	};
