import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveRealPath } from "../../filesystem/realpath";
import { hasPathListSeparator } from "../../utils";

const jobPrefix = "zerobyte-restic-secrets-";
const jobPattern = `${jobPrefix}??????`;

export const createRuntimeSecretsDir = async () => {
	const temp = await resolveRealPath(os.tmpdir());
	return fs.mkdtemp(path.join(temp, jobPrefix));
};

export const runtimeSecretPaths = async () => {
	const temp = await resolveRealPath(os.tmpdir());
	if (hasPathListSeparator(temp, "text")) {
		throw new Error("Temporary directory contains an unsupported path character");
	}

	const escapedTemp = temp
		.split(path.sep)
		.join("/")
		.replace(/[\\*?[\]]/g, "\\$&")
		.replaceAll("$", "[$]");

	const contains = (target: string) => {
		const [directory = ""] = path.relative(temp, target).split(path.sep, 1);
		return path.matchesGlob(directory, jobPattern);
	};

	return { temp, contains, exclude: path.posix.join(escapedTemp, jobPattern) };
};
