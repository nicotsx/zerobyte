import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveRealPath } from "../../filesystem/realpath";

const rootName = "zerobyte-restic-secrets";
const legacyJobPattern = "zerobyte-restic-??????";

export const runtimeSecretPaths = async () => {
	const temp = await resolveRealPath(os.tmpdir());
	const root = path.join(temp, rootName);
	const escapedTemp = temp
		.split(path.sep)
		.join("/")
		.replace(/[\\*?[\]]/g, "\\$&");

	const contains = (target: string) => {
		const [directory = ""] = path.relative(temp, target).toLowerCase().split(path.sep, 1);
		return directory === rootName || path.matchesGlob(directory, legacyJobPattern);
	};

	return {
		root,
		contains,
		excludes: [path.posix.join(escapedTemp, rootName), path.posix.join(escapedTemp, legacyJobPattern)],
	};
};

export const createRuntimeSecretsDir = async () => {
	const { root } = await runtimeSecretPaths();
	await fs.mkdir(root, { mode: 0o700, recursive: true });

	const stat = await fs.lstat(root);
	const unsafePermissions =
		process.platform !== "win32" && (stat.uid !== process.geteuid?.() || (stat.mode & 0o077) !== 0);
	if (!stat.isDirectory() || unsafePermissions) {
		throw new Error("Restic runtime secrets require a private directory owned by the current user");
	}

	return fs.mkdtemp(path.join(root, "job-"));
};
