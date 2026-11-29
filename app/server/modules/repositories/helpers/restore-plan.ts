import { BadRequestError, ServiceUnavailableError } from "http-errors-enhanced";
import { normalizeTrustedSourceRelativePath, type FilesystemSource } from "@zerobyte/contracts/volumes";
import nodePath from "node:path";
import { getBackupRepositoryCompatibility } from "@zerobyte/contracts/backup-context";
import { findCommonAncestor, isPathWithin } from "@zerobyte/core/utils";
import { getSafeAllowedLocationLabel, getSafeMachinePresentationLabel } from "~/lib/safe-presentation-label";
import { db } from "~/server/db/db";
import type { Repository } from "~/server/db/schema";
import { serverHasRuntimeFeature } from "~/server/lib/permission-service";
import { asShortId } from "~/server/utils/branded";
import { agentManager } from "../../agents/agents-manager";
import { LOCAL_AGENT_ID } from "../../agents/constants";
import { getVolumePath } from "../../volumes/helpers";
import { taskStore } from "../../tasks/tasks.store";
import { toMessage } from "~/server/utils/errors";
import type { RestoreSnapshotBody } from "../repositories.dto";

type RestoreRepository = Pick<Repository, "id" | "organizationId" | "type">;
export type RestoreSnapshot = { id: string; paths: string[]; tags?: string[] | null };

export type RestoreDestination =
	| { kind: "server"; path: string }
	| {
			kind: "source";
			agentId: string;
			location: { kind: "original" } | { kind: "folder"; folder: FilesystemSource };
	  };

export const readRestoreDestination = ({
	targetPath,
	targetAgentId,
	targetFolder,
}: Pick<RestoreSnapshotBody, "targetPath" | "targetAgentId" | "targetFolder">): RestoreDestination => {
	if (targetAgentId === undefined || targetAgentId === LOCAL_AGENT_ID) {
		if (targetFolder) throw new BadRequestError("Choose a server folder for this restore");
		const path = targetPath || "/";
		return { kind: "server", path: nodePath.resolve(path) === "/" ? "/" : path };
	}

	if (targetPath !== undefined) throw new BadRequestError("Choose a source-machine folder for this restore");
	if (!targetFolder) return { kind: "source", agentId: targetAgentId, location: { kind: "original" } };

	try {
		const relativePath = normalizeTrustedSourceRelativePath(targetFolder.relativePath);
		return {
			kind: "source",
			agentId: targetAgentId,
			location: { kind: "folder", folder: { rootId: targetFolder.rootId, relativePath } },
		};
	} catch (error) {
		throw new BadRequestError(toMessage(error));
	}
};

const unknownRestoreSourceReason =
	"This snapshot's source is not on this server. Restore the files to a folder on this server, or download them.";

const nonPosixRestoreReason =
	"Original location restore is unavailable for this snapshot. Restore it to a custom location instead.";

export const getRestoreBrowsePath = (paths: string[]) =>
	paths.every((path) => path.startsWith("/")) ? findCommonAncestor(paths) : "/";

const sourceUnavailable = (reason: string, needsSetup = false) => ({
	machine: null,
	unavailable: { reason, needsSetup },
});

const findSourceRestoreMachine = async (
	repository: RestoreRepository,
	snapshot: RestoreSnapshot,
	schedules: Array<{ repositoryId: string; shortId: string; volume: { agentId: string } }>,
	agentId: string | undefined,
) => {
	if (!agentId) return sourceUnavailable("Zerobyte could not link this snapshot to a backup job.");
	if (schedules.some((schedule) => schedule.volume.agentId !== agentId)) {
		return sourceUnavailable("This snapshot is linked to jobs on different machines.");
	}
	if (agentId === LOCAL_AGENT_ID) return { machine: null, unavailable: null };
	if (!serverHasRuntimeFeature("remoteAgents")) return sourceUnavailable("Remote agents are disabled.");
	if (!getBackupRepositoryCompatibility({ agentId }, repository.type).compatible) {
		return sourceUnavailable("The source machine cannot access this type of repository.");
	}

	const scheduleShortIds = schedules
		.filter((schedule) => schedule.repositoryId === repository.id)
		.map((schedule) => schedule.shortId);
	if (
		!scheduleShortIds.length ||
		!taskStore.hasCompletedBackupSnapshot({
			organizationId: repository.organizationId,
			scheduleShortIds,
			agentId,
			snapshotId: snapshot.id,
		})
	) {
		return sourceUnavailable(
			"No matching backup run links this snapshot to the current source machine and repository.",
		);
	}

	const agent = await db.query.agentsTable.findFirst({
		where: {
			id: agentId,
			organizationId: repository.organizationId,
			kind: "remote",
			revokedAt: { isNull: true },
		},
		columns: { id: true, name: true, capabilities: true },
	});
	if (!agent) return sourceUnavailable("The source machine is no longer available in this organization.");

	const name = getSafeMachinePresentationLabel(agent.name);
	const roots = agent.capabilities.trustedRoots
		?.filter((root) => root.canRestore)
		.map(({ id, label }) => ({ id, label: getSafeAllowedLocationLabel(label) }));
	if (!agent.capabilities.restore || !roots?.length) {
		return sourceUnavailable(`${name} has no restore-enabled folders.`, true);
	}

	return {
		machine: { id: agent.id, name, roots },
		unavailable: agentManager.isAgentReady(agentId)
			? null
			: { reason: `${name} is offline. Reconnect it and reload this page.`, needsSetup: false },
	};
};

export const getSnapshotRestorePlan = async (repository: RestoreRepository, snapshot: RestoreSnapshot) => {
	const schedules = snapshot.tags?.length
		? await db.query.backupSchedulesTable.findMany({
				where: { organizationId: repository.organizationId, shortId: { in: snapshot.tags.map(asShortId) } },
				with: { volume: true },
			})
		: [];
	const volumes = schedules.map((schedule) => schedule.volume);
	const managedPaths = [...new Set(volumes.filter((volume) => volume.config).map(getVolumePath))];
	const nonPosixReason = snapshot.paths.some((path) => !path.startsWith("/")) ? nonPosixRestoreReason : null;

	let serverOriginalLocationUnavailableReason =
		nonPosixReason ?? (volumes.length ? null : unknownRestoreSourceReason);
	if (volumes.some((volume) => volume.config?.readOnly)) {
		serverOriginalLocationUnavailableReason =
			"Original location restore is unavailable because the source volume is read-only. Restore to a custom location instead.";
	} else if (volumes.some((volume) => volume.agentId !== LOCAL_AGENT_ID)) {
		serverOriginalLocationUnavailableReason = unknownRestoreSourceReason;
	} else if (managedPaths.some((root) => snapshot.paths.some((path) => !isPathWithin(root, path)))) {
		serverOriginalLocationUnavailableReason =
			"This snapshot was created from paths that do not match its current linked volume. Restore it to a custom location instead.";
	}

	const agentId = volumes[0]?.agentId;
	const remoteSource = await findSourceRestoreMachine(repository, snapshot, schedules, agentId);

	return {
		queryBasePath: getRestoreBrowsePath(snapshot.paths),
		displayBasePath: managedPaths.length === 1 ? (managedPaths[0] ?? null) : null,
		serverOriginalLocationUnavailableReason,
		sourceMachine: remoteSource.machine && {
			...remoteSource.machine,
			originalLocationUnavailableReason: nonPosixReason ?? (snapshot.paths.length ? null : nonPosixRestoreReason),
		},
		sourceMachineUnavailable: remoteSource.unavailable,
	};
};

export const assertSourceRestoreDestination = async (
	repository: RestoreRepository,
	snapshot: RestoreSnapshot,
	{ agentId, location }: Extract<RestoreDestination, { kind: "source" }>,
) => {
	const { sourceMachine } = await getSnapshotRestorePlan(repository, snapshot);
	if (sourceMachine?.id !== agentId) {
		throw new BadRequestError("This snapshot cannot be restored on the requested source machine");
	}
	if (!agentManager.isAgentReady(agentId)) {
		throw new ServiceUnavailableError("The source machine is offline. Reconnect it before restoring.");
	}
	if (location.kind === "folder" && !sourceMachine.roots.some((root) => root.id === location.folder.rootId)) {
		throw new BadRequestError("The selected location does not allow restores");
	}
	if (location.kind === "original" && sourceMachine.originalLocationUnavailableReason) {
		throw new BadRequestError(sourceMachine.originalLocationUnavailableReason);
	}
};
