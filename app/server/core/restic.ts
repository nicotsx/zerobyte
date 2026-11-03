import { createRestic } from "@zerobyte/core/restic/server";
import type { ResticDeps } from "@zerobyte/core/restic";
import { DEFAULT_EXCLUDES, RCLONE_CONFIG_FILE, RESTIC_CACHE_DIR, RESTIC_PASS_FILE } from "./constants";
import { config } from "./config";
import { cryptoUtils } from "../utils/crypto";
import { db } from "../db/db";
import { validateSharedRepositoryExecution } from "~/server/lib/shared-instance-policy";

export const resticDeps: ResticDeps = {
	validateRepositoryConfig: validateSharedRepositoryExecution,
	get disableCache() {
		return config.sharedInstance.enabled;
	},
	resolveSecret: cryptoUtils.resolveSecret,
	getOrganizationResticPassword: async (organizationId: string) => {
		const secrets = await db.query.organizationSecretsTable.findFirst({
			where: { organizationId },
		});

		if (!secrets) {
			throw new Error(`Restic password not configured for organization ${organizationId}`);
		}

		return secrets.resticPassword;
	},
	resticCacheDir: RESTIC_CACHE_DIR,
	resticPassFile: RESTIC_PASS_FILE,
	defaultExcludes: DEFAULT_EXCLUDES,
	rcloneConfigFile: RCLONE_CONFIG_FILE,
	hostname: config.resticHostname,
	resticCommand: config.resticCommand,
};

export const restic = createRestic(resticDeps);
