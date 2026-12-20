import { createRestic } from "@zerobyte/core/restic/server";
import type { ResticDeps } from "@zerobyte/core/restic";
import { DEFAULT_EXCLUDES, RCLONE_CONFIG_FILE, RESTIC_CACHE_DIR, RESTIC_PASS_FILE } from "./constants";
import { config } from "./config";
import { repositorySecrets } from "./repository-secrets";

export const resticDeps: ResticDeps = {
	...repositorySecrets,
	resticCacheDir: RESTIC_CACHE_DIR,
	resticPassFile: RESTIC_PASS_FILE,
	defaultExcludes: DEFAULT_EXCLUDES,
	rcloneConfigFile: RCLONE_CONFIG_FILE,
	hostname: config.resticHostname,
	resticCommand: config.resticCommand,
};

export const restic = createRestic(resticDeps);
