import os from "node:os";
import path from "node:path";
import type { RestoreRunPayload } from "@zerobyte/contracts/agent-protocol";
import type { ResticDeps } from "@zerobyte/core/restic";
import { findCommonAncestor, isPathWithin } from "@zerobyte/core/utils";
import { sandboxedRestore, type RestoreSandbox } from "./restore-sandbox";
import { resolveRepositoryConfig, resolveRestoreDestination, type TrustedRootRegistry } from "../trusted-roots";

const REPOSITORY_BASE = process.env.ZEROBYTE_REPOSITORIES_DIR || "/var/lib/zerobyte/repositories";
const RESTIC_PASS_FILE = process.env.RESTIC_PASS_FILE || "/var/lib/zerobyte/data/restic.pass";

const getBlockedRestoreTargets = () =>
	[REPOSITORY_BASE, path.dirname(RESTIC_PASS_FILE), os.tmpdir()].map((target) => path.resolve(target));

const assertAllowedRestoreTarget = (target: string) => {
	const resolvedTarget = path.resolve(target);

	for (const blockedTarget of getBlockedRestoreTargets()) {
		if (isPathWithin(blockedTarget, resolvedTarget)) {
			throw new Error(
				"Restore target path is not allowed. Restoring to this path could overwrite critical system files or application data.",
			);
		}
	}
};

const getOriginalRestoreRoot = ({ include, exclude }: RestoreRunPayload["options"]) => {
	if (!include?.length || exclude?.length || include.some((entry) => path.posix.resolve(entry) !== entry)) {
		return undefined;
	}

	const parent = findCommonAncestor(include.map((entry) => path.posix.dirname(entry)));
	return parent === "/" ? undefined : parent;
};

export const nativeRestoreTarget = async (payload: RestoreRunPayload, deps: ResticDeps) => {
	assertAllowedRestoreTarget(payload.target);
	return { target: payload.target, originalRoot: undefined, repositoryConfig: payload.repositoryConfig, deps };
};

export const sandboxRestoreTarget =
	(roots: TrustedRootRegistry, sandbox: RestoreSandbox, protectedPaths: string[]) =>
	async (payload: RestoreRunPayload, deps: ResticDeps) => {
		const { target, targetRootId, options } = payload;
		if (!targetRootId && target !== "/") throw new Error("Choose a restore location on this machine");

		const destination = targetRootId ? { rootId: targetRootId, relativePath: target } : (options.include ?? []);
		const remote = await resolveRestoreDestination(roots, protectedPaths, destination);
		const repositoryConfig = await resolveRepositoryConfig(roots, payload.repositoryConfig);
		const repositoryPath = repositoryConfig.backend === "local" ? repositoryConfig.path : undefined;
		const sftp = repositoryConfig.backend === "sftp" ? repositoryConfig : undefined;
		return {
			target: remote.target,
			originalRoot: sandbox.kind === "bubblewrap" && !targetRootId ? getOriginalRestoreRoot(options) : undefined,
			repositoryConfig,
			deps: {
				...deps,
				spawnRestore: sandboxedRestore(sandbox, remote.grants, sftp, repositoryPath),
			},
		};
	};

export type ResolveRestoreTarget = (
	payload: RestoreRunPayload,
	deps: ResticDeps,
) => Promise<{
	target: string;
	originalRoot?: string;
	repositoryConfig: RestoreRunPayload["repositoryConfig"];
	deps: ResticDeps;
}>;
