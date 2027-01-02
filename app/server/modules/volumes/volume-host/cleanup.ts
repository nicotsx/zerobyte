import * as fs from "node:fs/promises";
import * as path from "node:path";
import { logger } from "@zerobyte/core/node";
import { isPathWithin, toMessage } from "@zerobyte/core/utils";
import { db } from "../../../db/db";
import { LOCAL_AGENT_ID } from "../../agents/constants";
import { Effect } from "effect";
import { runEffectPromise } from "../../../utils/errors";
import { TimeoutError } from "./timeout";
import { OPERATION_TIMEOUT, VOLUME_MOUNT_BASE } from "./constants";
import { isNodeJSErrnoException, readMountInfo } from "./fs";
import { executeUnmount } from "./backends/utils";
import { getVolumePath } from "./paths";

const resolveSavedPath = async (savedPath: string): Promise<string> => {
	if (savedPath.split(path.sep).includes(".."))
		throw new Error("Cannot safely resolve saved source with parent traversal");

	try {
		return await fs.realpath(savedPath);
	} catch (error) {
		if (!isNodeJSErrnoException(error) || error.code !== "ENOENT") throw error;

		const entry = await fs.lstat(savedPath).catch((inspectionError: unknown) => {
			if (isNodeJSErrnoException(inspectionError) && inspectionError.code === "ENOENT") return undefined;
			throw inspectionError;
		});
		const parentPath = path.dirname(savedPath);
		if (entry || parentPath === savedPath) throw error;

		return path.join(await resolveSavedPath(parentPath), path.basename(savedPath));
	}
};

const hasSavedSource = async (fullPath: string) => {
	const volumes = await db.query.volumesTable.findMany({ where: { agentId: LOCAL_AGENT_ID, sourceKind: "managed" } });
	const savedPaths = volumes.map((volume) => getVolumePath(volume));

	if (
		savedPaths.some((savedPath) => {
			const lexicalPath = path.resolve(savedPath);
			return isPathWithin(fullPath, lexicalPath) || isPathWithin(lexicalPath, fullPath);
		})
	) {
		return true;
	}

	const canonicalPath = await fs.realpath(fullPath);

	for (const savedPath of savedPaths) {
		const canonicalSavedPath = await resolveSavedPath(savedPath);
		if (isPathWithin(canonicalPath, canonicalSavedPath) || isPathWithin(canonicalSavedPath, canonicalPath)) {
			return true;
		}
	}

	return false;
};

const isRealDirectory = async (directory: string) => {
	const stat = await fs.lstat(directory).catch((error: unknown) => {
		if (isNodeJSErrnoException(error) && error.code === "ENOENT") return undefined;
		throw error;
	});

	return stat?.isDirectory() === true;
};

type CleanupAction = { type: "skip" | "remove" } | { type: "unmount"; mountPoint: string };

const inspectCandidate = async (name: string, fullPath: string, mountPath: string): Promise<CleanupAction> => {
	const mounts = await readMountInfo();
	const contained = mounts.filter((mount) => isPathWithin(fullPath, path.resolve(mount.mountPoint)));
	if (contained.length === 0) return { type: "remove" };

	const mountPoint = contained[0]?.mountPoint;
	if (contained.length !== 1 || mountPoint !== mountPath) return { type: "skip" };
	if (!/^[A-Za-z0-9_-]{8}$/.test(name)) return { type: "skip" };
	if (!(await isRealDirectory(VOLUME_MOUNT_BASE))) return { type: "skip" };
	if (!(await isRealDirectory(fullPath)) || !(await isRealDirectory(mountPoint))) return { type: "skip" };
	if (await hasSavedSource(fullPath)) return { type: "skip" };

	return { type: "unmount", mountPoint };
};

const canRemove = async (fullPath: string, wasMounted: boolean) => {
	if (wasMounted) {
		const mounts = await readMountInfo();
		if (mounts.some((mount) => isPathWithin(fullPath, path.resolve(mount.mountPoint)))) return false;
	}
	if (!(await isRealDirectory(VOLUME_MOUNT_BASE)) || !(await isRealDirectory(fullPath))) return false;
	return !(await hasSavedSource(fullPath));
};

export const cleanupDanglingVolumeMountDirectories = async (signal?: AbortSignal) => {
	// Filesystem reads can outlive interruption. Only the caller may mutate the mount tree.
	const inspect = <A>(read: () => Promise<A>) =>
		runEffectPromise(
			Effect.tryPromise({ try: read, catch: (error) => error }).pipe(
				Effect.timeoutOrElse({
					duration: OPERATION_TIMEOUT,
					orElse: () => Effect.fail(new TimeoutError("Volume mount inspection timed out")),
				}),
			),
			{ signal },
		);

	const volumeDirs = await inspect(async () => {
		await readMountInfo();
		if (!(await isRealDirectory(VOLUME_MOUNT_BASE))) return [];
		return fs.readdir(VOLUME_MOUNT_BASE, { withFileTypes: true });
	});

	for (const dir of volumeDirs) {
		if (!dir.isDirectory()) continue;
		const fullPath = path.resolve(VOLUME_MOUNT_BASE, dir.name);
		const mountPath = path.join(fullPath, "_data");

		try {
			const action = await inspect(() => inspectCandidate(dir.name, fullPath, mountPath));
			if (action.type === "skip") continue;
			if (action.type === "unmount") {
				signal?.throwIfAborted();
				await executeUnmount(action.mountPoint);
			}

			if (!(await inspect(() => canRemove(fullPath, action.type === "unmount")))) continue;
			signal?.throwIfAborted();
			await fs.rmdir(mountPath).catch((error: unknown) => {
				if (!isNodeJSErrnoException(error) || error.code !== "ENOENT") throw error;
			});
			signal?.throwIfAborted();
			await fs.rmdir(fullPath);
			logger.info(`Removed stale volume mount directory ${fullPath}`);
		} catch (error) {
			if (signal?.aborted || error instanceof TimeoutError) throw error;
			logger.warn(`Failed to remove stale volume mount directory ${fullPath}: ${toMessage(error)}`);
		}
	}
};
