import * as fs from "node:fs/promises";
import * as os from "node:os";
import type { BackendConfig } from "@zerobyte/contracts/volumes";
import { logger, safeExec } from "@zerobyte/core/node";
import { toMessage } from "@zerobyte/core/utils";
import { OPERATION_TIMEOUT } from "../constants";
import { withMountChangeTimeout, withTimeout } from "../timeout";
import { getMountForPath } from "../fs";
import type { VolumeBackend } from "../types";
import { assertMounted, executeUnmount } from "./utils";

const isUnsupportedAclMountOptionError = (message: string) =>
	/invalid argument|unknown mount option|unrecognized mount option|bad option/i.test(message);

const toSmbMountError = (error: unknown, usingContainerMapping: boolean) => {
	const message = toMessage(error);

	if (usingContainerMapping || !isUnsupportedAclMountOptionError(message)) {
		return message;
	}

	return `${message} Your host/kernel may not support cifsacl, idsfromsid, or modefromsid. Enable "Map all files to container user/group" to fall back to the old uid/gid mapping behavior.`;
};

const checkHealth = async (mountPath: string) => {
	const run = async () => {
		await assertMounted(mountPath, (fstype) => fstype === "cifs");

		logger.debug(`SMB volume at ${mountPath} is healthy and mounted.`);
		return { status: "mounted" as const };
	};

	try {
		return await withTimeout(run(), OPERATION_TIMEOUT, "SMB health check");
	} catch (error) {
		const message = toMessage(error);
		if (message !== "Volume is not mounted") {
			logger.error("SMB volume health check failed:", message);
		}
		return { status: "error" as const, error: message };
	}
};

const unmount = async (mountPath: string) => {
	if (os.platform() !== "linux") {
		logger.error("SMB unmounting is only supported on Linux hosts.");
		return { status: "error" as const, error: "SMB unmounting is only supported on Linux hosts." };
	}

	const run = async () => {
		const mount = await getMountForPath(mountPath);
		if (!mount || mount.mountPoint !== mountPath) {
			logger.debug(`Path ${mountPath} is not a mount point. Skipping unmount.`);
			return { status: "unmounted" as const };
		}

		await executeUnmount(mountPath);
		await fs.rmdir(mountPath).catch(() => {});

		logger.info(`SMB volume at ${mountPath} unmounted successfully.`);
		return { status: "unmounted" as const };
	};

	try {
		return await withMountChangeTimeout(run(), OPERATION_TIMEOUT, "SMB unmount");
	} catch (error) {
		logger.error("Error unmounting SMB volume", { mountPath, error: toMessage(error) });
		return { status: "error" as const, error: toMessage(error) };
	}
};

const mountShare = async (source: string, mountPath: string, options: string, password: string) => {
	const deadline = Date.now() + OPERATION_TIMEOUT;
	const result = await safeExec({
		command: "mount",
		args: ["-t", "cifs", "-o", options, source, mountPath],
		env: { PASSWD: password },
		timeout: OPERATION_TIMEOUT,
	});
	if (result.exitCode === 0) return;

	const error = result.stderr.trim() || result.stdout.trim();
	const isCapabilityError = error.split("\n").includes("Unable to apply new capability set.");

	if (!isCapabilityError) {
		throw new Error(`Mount command failed with exit code ${result.exitCode}: ${error || "unknown error"}`);
	}

	if (password.includes(",")) {
		throw new Error(
			"SMB passwords containing commas require mount.cifs. In Docker, add DAC_READ_SEARCH to cap_add.",
		);
	}

	const remaining = deadline - Date.now();
	if (remaining <= 0) throw new Error("SMB mount timed out");

	const retry = await safeExec({
		command: "mount",
		args: ["-i", "-t", "cifs", "-o", `${options},password=${password}`, source, mountPath],
		timeout: remaining,
	});
	if (retry.timedOut) throw new Error("SMB mount timed out");
	if (retry.exitCode !== 0) {
		throw new Error(`Direct SMB mount failed with exit code ${retry.exitCode}. Check the share and credentials.`);
	}
};

const mount = async (config: BackendConfig, mountPath: string) => {
	logger.debug(`Mounting SMB volume ${mountPath}...`);

	if (config.backend !== "smb") {
		logger.error("Provided config is not for SMB backend");
		return { status: "error" as const, error: "Provided config is not for SMB backend" };
	}

	if (os.platform() !== "linux") {
		logger.error("SMB mounting is only supported on Linux hosts.");
		return { status: "error" as const, error: "SMB mounting is only supported on Linux hosts." };
	}

	const { status } = await checkHealth(mountPath);
	if (status === "mounted") return { status: "mounted" as const };

	if (status === "error") {
		logger.debug(`Trying to unmount any existing mounts at ${mountPath} before mounting...`);
		await unmount(mountPath);
	}

	const run = async () => {
		await fs.mkdir(mountPath, { recursive: true });
		const usingContainerMapping = config.mapToContainerUidGid ?? true;
		const options = [`port=${config.port}`, "iocharset=utf8"];

		if (usingContainerMapping) {
			const { uid, gid } = os.userInfo();
			options.push(`uid=${uid}`, `gid=${gid}`);
		} else {
			options.push("cifsacl", "idsfromsid", "modefromsid");
		}

		const username = config.guest ? "guest" : (config.username ?? "user");
		const password = config.guest ? "" : (config.password ?? "");
		options.push(`username=${username}`);

		if (config.domain) options.push(`domain=${config.domain}`);
		if (config.vers && config.vers !== "auto") options.push(`vers=${config.vers}`);
		if (config.readOnly) options.push("ro");

		const source = `//${config.server}/${config.share}`;

		logger.debug(`Mounting SMB volume ${mountPath}...`);
		logger.info(`Executing SMB mount for ${source} at ${mountPath}`);

		try {
			await mountShare(source, mountPath, options.join(","), password);
		} catch (error) {
			const message = toSmbMountError(error, usingContainerMapping);
			logger.error(`SMB mount failed: ${message}`);
			throw new Error(message);
		}

		logger.info(`SMB volume at ${mountPath} mounted successfully.`);
		return { status: "mounted" as const };
	};

	try {
		return await withMountChangeTimeout(run(), OPERATION_TIMEOUT, "SMB mount");
	} catch (error) {
		logger.error("Error mounting SMB volume", { error: toMessage(error) });
		return { status: "error" as const, error: toMessage(error) };
	}
};

export const makeSmbBackend = (config: BackendConfig, mountPath: string): VolumeBackend => ({
	mount: () => mount(config, mountPath),
	unmount: () => unmount(mountPath),
	checkHealth: () => checkHealth(mountPath),
});
