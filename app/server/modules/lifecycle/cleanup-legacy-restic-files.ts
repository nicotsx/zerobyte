import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const legacyWorkspace = /^zerobyte-restic-[a-zA-Z0-9]{6}$/;
const legacyFiles = [
	/^zerobyte-pass-[a-f0-9]{16}\.txt$/,
	/^zerobyte-gcs-[a-f0-9]{16}\.json$/,
	/^zerobyte-ssh-[a-f0-9]{16}$/,
	/^zerobyte-known-hosts-[a-f0-9]{16}$/,
	/^zerobyte-cacert-[a-f0-9]{16}\.pem$/,
];

const cleanWorkspace = async (directory: string, uid: number) => {
	const stat = await fs.lstat(directory);
	if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o700) return;

	const entries = await fs.readdir(directory);
	let removed = 0;
	for (const name of entries) {
		if (!legacyFiles.some((pattern) => pattern.test(name))) continue;

		const file = path.join(directory, name);
		const info = await fs.lstat(file);
		if (!info.isFile() || info.uid !== uid || info.nlink !== 1 || (info.mode & 0o7777) !== 0o600) continue;

		await fs.unlink(file);
		removed++;
	}

	if (removed > 0 && removed === entries.length) await fs.rmdir(directory);
};

export const cleanupLegacyResticFiles = async () => {
	const uid = process.geteuid?.();
	if (uid === undefined) return;

	const temp = await fs.realpath(os.tmpdir());
	const stat = await fs.stat(temp);
	const sharedWithoutStickyBit = (stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0;
	if ((stat.uid !== uid && stat.uid !== 0) || sharedWithoutStickyBit) {
		throw new Error("Skipping cleanup in an unsafe temporary directory");
	}

	let firstFailure: unknown;
	for (const name of await fs.readdir(temp)) {
		if (!legacyWorkspace.test(name)) continue;

		try {
			await cleanWorkspace(path.join(temp, name), uid);
		} catch (error) {
			firstFailure ??= error;
		}
	}
	if (firstFailure) throw firstFailure;
};
