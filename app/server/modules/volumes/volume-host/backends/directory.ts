import * as fs from "node:fs/promises";
import type { BackendConfig } from "@zerobyte/contracts/volumes";
import { logger } from "@zerobyte/core/node";
import { toMessage } from "@zerobyte/core/utils";
import { OPERATION_TIMEOUT } from "../constants";
import { withTimeout } from "../timeout";
import type { VolumeBackend } from "../types";

const probeDirectory = async (path: string) => {
	await fs.access(path);
	return fs.stat(path);
};

const checkHealth = async (config: BackendConfig) => {
	if (config.backend !== "directory") {
		return { status: "error" as const, error: "Invalid backend type" };
	}

	try {
		const stats = await withTimeout(probeDirectory(config.path), OPERATION_TIMEOUT, "Directory health check");

		if (!stats.isDirectory()) {
			return { status: "error" as const, error: "Path is not a directory" };
		}

		return { status: "mounted" as const };
	} catch (error) {
		logger.error("Directory health check failed:", error);
		return { status: "error" as const, error: toMessage(error) };
	}
};

export const makeDirectoryBackend = (config: BackendConfig, _: string): VolumeBackend => ({
	mount: () => checkHealth(config),
	unmount: () => checkHealth(config),
	checkHealth: () => checkHealth(config),
});
