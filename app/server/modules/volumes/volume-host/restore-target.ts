import * as os from "node:os";
import * as path from "node:path";
import { isPathWithin } from "@zerobyte/core/utils";
import { BadRequestError } from "http-errors-enhanced";
import { config } from "~/server/core/config";
import {
	DATABASE_URL,
	RCLONE_CONFIG_DIR,
	REPOSITORY_BASE,
	RESTIC_CACHE_DIR,
	RESTIC_PASS_FILE,
} from "~/server/core/constants";

export const restoreTarget = (target?: string) => {
	const resolved = path.resolve(target || "/");
	const blocked = [
		REPOSITORY_BASE,
		RESTIC_CACHE_DIR,
		RCLONE_CONFIG_DIR,
		"/app",
		DATABASE_URL === ":memory:" ? undefined : path.dirname(path.resolve(DATABASE_URL)),
		path.dirname(path.resolve(RESTIC_PASS_FILE)),
		path.resolve(os.tmpdir()),
		config.provisioningPath ? path.dirname(path.resolve(config.provisioningPath)) : undefined,
	];
	if (blocked.some((root) => root !== undefined && isPathWithin(root, resolved))) {
		throw new BadRequestError(
			"Restore target path is not allowed. Restoring to this path could overwrite critical system files or application data.",
		);
	}
	return !target || resolved === "/" ? "/" : target;
};
