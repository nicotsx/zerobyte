import * as fs from "node:fs/promises";
import { createHash } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import type { BackendConfig } from "@zerobyte/contracts/volumes";
import { FILE_MODES, logger, writeFileWithMode } from "@zerobyte/core/node";
import { toMessage } from "@zerobyte/core/utils";
import { OPERATION_TIMEOUT, SSH_KEYS_DIR } from "../constants";
import { getMountForPath } from "../fs";
import { withMountChangeTimeout, withTimeout } from "../timeout";
import type { VolumeBackend, VolumeBackendResult } from "../types";
import { executeUnmount } from "./utils";

const getMountPathHash = (mountPath: string) => createHash("sha256").update(mountPath).digest("hex").slice(0, 16);
const getPrivateKeyPath = (mountPath: string) => path.join(SSH_KEYS_DIR, `${getMountPathHash(mountPath)}.key`);
const getKnownHostsPath = (mountPath: string) => path.join(SSH_KEYS_DIR, `${getMountPathHash(mountPath)}.known_hosts`);

const ensurePrivateSshKeysDir = async () => {
	const { uid } = os.userInfo();

	try {
		await fs.mkdir(SSH_KEYS_DIR, { mode: 0o700 });
	} catch (error) {
		if (!isNodeErrnoException(error) || error.code !== "EEXIST") throw error;

		const stats = await fs.lstat(SSH_KEYS_DIR);
		if (!stats.isDirectory() || stats.isSymbolicLink() || stats.uid !== uid) {
			throw new Error(`Refusing to use unsafe SSH keys directory: ${SSH_KEYS_DIR}`);
		}
	}

	await fs.chmod(SSH_KEYS_DIR, 0o700);
};

const isNodeErrnoException = (error: unknown): error is NodeJS.ErrnoException => {
	return error instanceof Error && "code" in error;
};

const runSshfs = async (args: string[], password?: string) =>
	new Promise<void>((resolve, reject) => {
		const child = spawn("sshfs", args, { stdio: ["pipe", "pipe", "pipe"], timeout: OPERATION_TIMEOUT * 2 });
		let stdout = "";
		let stderr = "";

		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");

		child.stdout.on("data", (data) => {
			stdout += data;
		});
		child.stderr.on("data", (data) => {
			stderr += data;
		});
		child.on("error", (error) => {
			reject(new Error(`Failed to start sshfs: ${error.message}`));
		});
		child.on("close", (code) => {
			if (code === 0) {
				resolve();
				return;
			}

			const errorMsg = stderr.trim() || stdout.trim() || "Unknown error";
			reject(new Error(`Failed to mount SFTP volume: ${errorMsg}`));
		});

		if (password) child.stdin.write(password);
		child.stdin.end();
	});

const checkHealth = async (mountPath: string): Promise<VolumeBackendResult> => {
	try {
		const mount = await withTimeout(getMountForPath(mountPath), OPERATION_TIMEOUT, "SFTP health check");
		if (!mount || mount.mountPoint !== mountPath) return { status: "unmounted" };
		if (mount.fstype !== "fuse.sshfs") {
			return { status: "error", error: `Invalid filesystem type: ${mount.fstype} (expected fuse.sshfs)` };
		}
		return { status: "mounted" };
	} catch (error) {
		return { status: "error", error: toMessage(error), inconclusive: true };
	}
};

const unmount = async (mountPath: string) => {
	if (os.platform() !== "linux") {
		logger.error("SFTP unmounting is only supported on Linux hosts.");
		return { status: "error" as const, error: "SFTP unmounting is only supported on Linux hosts." };
	}

	const run = async () => {
		const mount = await getMountForPath(mountPath);
		if (!mount || mount.mountPoint !== mountPath) {
			logger.debug(`Path ${mountPath} is not a mount point. Skipping unmount.`);
		} else {
			await executeUnmount(mountPath);
		}

		await fs.unlink(getPrivateKeyPath(mountPath)).catch(() => {});
		await fs.unlink(getKnownHostsPath(mountPath)).catch(() => {});
		await fs.rmdir(mountPath).catch(() => {});

		logger.info(`SFTP volume at ${mountPath} unmounted successfully.`);
		return { status: "unmounted" as const };
	};

	try {
		return await withMountChangeTimeout(run(), OPERATION_TIMEOUT, "SFTP unmount");
	} catch (error) {
		logger.error("Error unmounting SFTP volume", { mountPath, error: toMessage(error) });
		return { status: "error" as const, error: toMessage(error) };
	}
};

const mount = async (config: BackendConfig, mountPath: string) => {
	logger.debug(`Mounting SFTP volume ${mountPath}...`);

	if (config.backend !== "sftp") {
		logger.error("Provided config is not for SFTP backend");
		return { status: "error" as const, error: "Provided config is not for SFTP backend" };
	}

	if (config.allowUnsafeSymlinkTargets && (config.skipHostKeyCheck || !config.knownHosts?.trim())) {
		logger.error("Unsafe SFTP symlink targets require host key verification with known hosts.");
		return {
			status: "error" as const,
			error: "Unsafe symlink targets require host key verification with known hosts",
		};
	}

	if (os.platform() !== "linux") {
		logger.error("SFTP mounting is only supported on Linux hosts.");
		return { status: "error" as const, error: "SFTP mounting is only supported on Linux hosts." };
	}

	const health = await checkHealth(mountPath);
	if (health.status === "mounted" || health.inconclusive) return health;

	if (health.status === "error") {
		logger.debug(`Trying to unmount any existing mounts at ${mountPath} before mounting...`);
		await unmount(mountPath);
	}

	const run = async () => {
		await fs.mkdir(mountPath, { recursive: true });
		await ensurePrivateSshKeysDir();
		const { uid, gid } = os.userInfo();
		const options = [
			"reconnect",
			"ServerAliveInterval=15",
			"ServerAliveCountMax=3",
			"allow_other",
			`uid=${uid}`,
			`gid=${gid}`,
		];

		if (config.allowUnsafeSymlinkTargets) {
			options.push("no_contain_symlinks");
		}

		if (config.allowLegacySshRsa) {
			options.push("ssh_command=ssh -oHostKeyAlgorithms=+ssh-rsa -oPubkeyAcceptedAlgorithms=+ssh-rsa");
		}

		if (config.skipHostKeyCheck) {
			options.push("StrictHostKeyChecking=no", "UserKnownHostsFile=/dev/null");
		} else if (config.knownHosts) {
			await writeFileWithMode(getKnownHostsPath(mountPath), config.knownHosts, FILE_MODES.ownerReadWrite);
			options.push(`UserKnownHostsFile=${getKnownHostsPath(mountPath)}`, "StrictHostKeyChecking=yes");
		} else {
			options.push("StrictHostKeyChecking=yes");
		}

		if (config.readOnly) options.push("ro");
		if (config.port) options.push(`port=${config.port}`);
		if (config.privateKey) {
			let key = config.privateKey.replace(/\r\n/g, "\n");
			if (!key.endsWith("\n")) key += "\n";
			await writeFileWithMode(getPrivateKeyPath(mountPath), key, FILE_MODES.ownerReadWrite);
			options.push(`IdentityFile=${getPrivateKeyPath(mountPath)}`, "IdentityAgent=none");
		}

		const args = [`${config.username}@${config.host}:${config.path || ""}`, mountPath, "-o", options.join(",")];
		if (config.password) args.push("-o", "password_stdin");
		logger.info(`Executing sshfs: sshfs ${args.join(" ")}`);
		await runSshfs(args, config.password);

		logger.info(`SFTP volume at ${mountPath} mounted successfully.`);
		return { status: "mounted" as const };
	};

	try {
		return await withMountChangeTimeout(run(), OPERATION_TIMEOUT * 2, "SFTP mount");
	} catch (error) {
		logger.error("Error mounting SFTP volume", { error: toMessage(error) });
		return { status: "error" as const, error: toMessage(error) };
	}
};

export const makeSftpBackend = (config: BackendConfig, mountPath: string): VolumeBackend => ({
	mount: () => mount(config, mountPath),
	unmount: () => unmount(mountPath),
	checkHealth: () => checkHealth(mountPath),
});
