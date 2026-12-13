import type { RestoreSandboxIssue } from "@zerobyte/contracts/agent-protocol";
import { spawnSync } from "node:child_process";
import { closeSync, constants, existsSync, openSync } from "node:fs";
import { mkdir, mkdtemp, open, readlink, type FileHandle } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { safeSpawn } from "@zerobyte/core/node";
import type { ResticDeps } from "@zerobyte/core/restic";
import type { RestoreGrant } from "../trusted-roots";

// O_PATH is not exposed by node:fs on Linux x64 or arm64.
const O_PATH = 0x200000;
export type RestoreSandbox = { kind: "container" } | { kind: "bubblewrap"; command: string };

const readOnly = (path: string) => ["--ro-bind-try", path, path];

const proxyKeys = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"];

export type SftpOptions = { knownHosts?: string; skipHostKeyCheck: boolean };

const sshMounts = (sftp?: SftpOptions) => {
	if (!sftp) return [];
	const mounts = ["--ro-bind", "/usr/bin/ssh", "/usr/bin/ssh"];
	if (sftp.knownHosts || sftp.skipHostKeyCheck) return mounts;

	// OpenSSH looks up the account home via passwd, independently of the private HOME.
	const userHosts = join(userInfo().homedir, ".ssh", "known_hosts");
	for (const file of [userHosts, "/etc/ssh/ssh_known_hosts"]) {
		mounts.push(...readOnly(file), ...readOnly(file + "2"));
	}
	return mounts;
};

const baseArgs = [
	"--cap-drop",
	"ALL",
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

type ProbeFailure = { kind: "unavailable"; issue: RestoreSandboxIssue; detail?: string };

export const sandboxProbeFailure = (stderr: string, code?: string): ProbeFailure => {
	const detail = stderr.trim().slice(0, 512);
	let issue: RestoreSandboxIssue = "failed";

	if (code === "ETIMEDOUT") issue = "timeout";
	else if (code === "EACCES" || code === "EPERM") issue = "execution";
	else if (/creat(?:e|ing).*namespace|unshare.*namespace/i.test(detail)) issue = "namespaces";
	else if (/permission denied|operation not permitted/i.test(detail)) issue = "denied";

	return { kind: "unavailable", issue, detail };
};

export const getRestoreSandbox = (command: string | undefined): RestoreSandbox | ProbeFailure => {
	if (process.platform !== "linux") return { kind: "unavailable", issue: "unsupported" };
	// Only the agent image installs this marker. Never infer a deployment from cgroups or a failed probe.
	if (existsSync("/usr/share/zerobyte-agent/container")) return { kind: "container" };
	if (!command || !existsSync(command)) return { kind: "unavailable", issue: "missing" };

	let fd: number | undefined;
	try {
		fd = openSync("/usr/bin/true", O_PATH);
		const probe = spawnSync(command, [...baseArgs, "--ro-bind-fd", "3", "/probe", "--", "/probe"], {
			env: {},
			stdio: ["ignore", "ignore", "pipe", fd],
			encoding: "utf8",
			timeout: 3000,
		});
		if (probe.status === 0) return { kind: "bubblewrap", command };
		const error = probe.error;
		const code = error && "code" in error && typeof error.code === "string" ? error.code : undefined;

		return sandboxProbeFailure(probe.stderr || error?.message || "", code);
	} catch (error) {
		return { kind: "unavailable", issue: "failed", detail: String(error) };
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
};

// Pass the verified inode to Bubblewrap, so it does not have to resolve the path again.
const pin = async (path: string, handles: FileHandle[]) => {
	const file = await open(path, O_PATH | constants.O_NOFOLLOW);
	handles.push(file);
	const fd = `/proc/self/fd/${file.fd}`;
	const stat = await file.stat();
	if (!stat.isDirectory() || (await readlink(fd)) !== path) {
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
	(
		sandbox: RestoreSandbox,
		grants: RestoreGrant[],
		sftp?: SftpOptions,
		repositoryPath?: string,
	): NonNullable<ResticDeps["spawnRestore"]> =>
	async (operation, { command, args, env, ...options }) => {
		const secrets = env?._RUNTIME_SECRETS_DIR;
		if (!secrets || !grants.length) throw new Error("Missing restore sandbox workspace or destination");
		const executable = Bun.which(command, { PATH: env.PATH });
		if (!executable) throw new Error("Cannot locate Restic for the restore sandbox");

		// Both deployments use the per-command secrets scope for cleanup.
		const work = await mkdtemp(join(secrets, "work-"));
		const proxy = Object.fromEntries(
			proxyKeys.filter((key) => process.env[key]).map((key) => [key, process.env[key]]),
		);
		const spawnOptions = {
			...options,
			inheritEnv: false,
			env: { ...proxy, ...env, HOME: work, TMPDIR: work, RESTIC_CACHE_DIR: join(work, "cache") },
		};
		if (sandbox.kind === "container") {
			return safeSpawn({ ...spawnOptions, command: executable, args });
		}

		// Destination grants cannot overlap the private workspace, even when restoring /usr/bin.
		const sandboxExecutable = join(work, "restic");
		const mounts = [
			...baseArgs,
			"--ro-bind",
			secrets,
			secrets,
			"--bind",
			work,
			work,
			"--ro-bind",
			executable,
			sandboxExecutable,
			...[
				"/etc/hosts",
				"/etc/resolv.conf",
				"/etc/nsswitch.conf",
				"/etc/passwd",
				"/etc/ssl/certs",
				"/etc/pki/tls/certs",
				"/etc/pki/ca-trust",
			].flatMap(readOnly),
			...sshMounts(sftp),
		];
		// Only a privileged restore needs to write files owned by other users and restore their metadata.
		if (operation === "restore" && process.getuid?.() === 0) {
			for (const capability of ["CAP_CHOWN", "CAP_DAC_OVERRIDE", "CAP_FOWNER", "CAP_FSETID"]) {
				mounts.push("--cap-add", capability);
			}
		}

		const handles: FileHandle[] = [];
		const extraFds: number[] = [];
		try {
			// Restic only needs to write locks in a local repository, including during stale-lock recovery.
			if (repositoryPath) {
				for (const [flag, path] of [
					["--ro-bind-fd", repositoryPath],
					["--bind-fd", join(repositoryPath, "locks")],
				] as const) {
					const file = await pin(path, handles);
					mounts.push(flag, String(3 + extraFds.length), path);
					extraFds.push(file.fd);
				}
			}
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
				args: [...mounts, "--", sandboxExecutable, ...args],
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
