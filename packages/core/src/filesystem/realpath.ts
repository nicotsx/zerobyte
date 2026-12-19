import * as fs from "node:fs";
import * as promises from "node:fs/promises";
import { promisify } from "node:util";

const nonNativeRealpath = promisify(fs.realpath);

const canRetryRealpath = (error: unknown) =>
	process.platform === "win32" && error instanceof Error && "code" in error && error.code === "EUNKNOWN";

const normalizeDriveRoot = (resolved: string) =>
	process.platform === "win32" && /^[a-z]:$/i.test(resolved) ? `${resolved}\\` : resolved;

export const resolveRealPathSync = (value: string) => {
	try {
		return normalizeDriveRoot(fs.realpathSync.native(value));
	} catch (error) {
		if (!canRetryRealpath(error)) throw error;
		return normalizeDriveRoot(fs.realpathSync(value));
	}
};

export const resolveRealPath = async (value: string) => {
	try {
		return normalizeDriveRoot(await promises.realpath(value));
	} catch (error) {
		if (!canRetryRealpath(error)) throw error;
		return normalizeDriveRoot(await nonNativeRealpath(value));
	}
};
