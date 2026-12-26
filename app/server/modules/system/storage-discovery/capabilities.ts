import * as fs from "node:fs/promises";
import { RCLONE_CONFIG_DIR, RCLONE_CONFIG_FILE } from "../../../core/constants";
import { logger } from "@zerobyte/core/node";

export const detectCapabilities = async () => ({
	rclone: await detectRclone(),
	sysAdmin: await detectSysAdmin(),
});

async function detectRclone(): Promise<boolean> {
	try {
		await fs.access(RCLONE_CONFIG_FILE);

		logger.info("rclone capability: enabled");
		return true;
	} catch {
		logger.warn(
			`rclone capability: disabled. To enable: mount rclone config at ${RCLONE_CONFIG_DIR} in compose.yaml`,
		);
		return false;
	}
}

async function detectSysAdmin(): Promise<boolean> {
	if (process.platform !== "linux") {
		logger.warn("sysAdmin capability: disabled. Non-Linux platform detected");
		return false;
	}

	try {
		const procStatus = await fs.readFile("/proc/self/status", "utf-8");

		const effective = /^CapEff:[ \t]+([a-f0-9]+)$/im.exec(procStatus)?.[1];
		if (!effective) {
			logger.warn("sysAdmin capability: disabled. Could not parse CapEff from /proc/self/status");
			return false;
		}

		const capSysAdmin = 1n << 21n;
		if ((BigInt(`0x${effective}`) & capSysAdmin) !== 0n) {
			logger.info("sysAdmin capability: enabled (CAP_SYS_ADMIN detected)");
			return true;
		}
	} catch {
		logger.warn("sysAdmin capability: disabled. Could not read /proc/self/status");
		return false;
	}

	logger.warn("sysAdmin capability: disabled. To enable: add 'cap_add: SYS_ADMIN' in compose.yaml");
	return false;
}
