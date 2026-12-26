import { BadRequestError, ServiceUnavailableError } from "http-errors-enhanced";
import { normalizeTrustedSourceRelativePath } from "@zerobyte/contracts/volumes";
import { isAgentDisk } from "@zerobyte/contracts/backup-context";
import { Result } from "effect";
import { allowsRestore, restoreRoots } from "~/server/execution/machine-permissions";
import { getExecutionPlanner, type AgentTarget } from "~/server/execution/planner";
import { requirePlan } from "~/server/execution/require-plan";
import { runFilesystemCommand } from "../../volumes/volume-execution-source";
import { findCommonAncestor, isPathWithin } from "@zerobyte/core/utils";
import { getSafeAllowedLocationLabel, getSafeMachinePresentationLabel } from "~/lib/safe-presentation-label";
import { db } from "~/server/db/db";
import type { Repository } from "~/server/db/schema";
import { serverHasRuntimeFeature } from "~/server/lib/permission-service";
import { asShortId } from "~/server/utils/branded";
import { agentManager } from "../../agents/agents-manager";
import { LOCAL_AGENT_ID } from "../../agents/constants";
import { getVolumeHost } from "../../volumes/volume-host/service";
import { taskStore } from "../../tasks/tasks.store";
import { runEffectPromise, toMessage } from "~/server/utils/errors";
import type { Snapshot } from "@zerobyte/core/restic";
import type { GetSnapshotDetailsDto, RestoreSnapshotBody } from "../repositories.dto";

type RestoreRepository = Pick<Repository, "id" | "organizationId" | "type" | "agentId" | "allowedAgentIds">;
export type RestoreSnapshot = Pick<Snapshot, "id" | "short_id" | "paths" | "tags">;

type RestoreLocation =
	| { kind: "server"; target: string; targetRootId?: never; displayTarget: string }
	| { kind: "source-original"; target: "/"; targetRootId?: never; displayTarget: "/" }
	| { kind: "source-folder"; target: string; targetRootId: string; displayTarget: string };

type DestinationInput = Pick<RestoreSnapshotBody, "targetPath" | "targetAgentId" | "targetFolder">;
export type RestoreDestination = RestoreLocation & { agent: AgentTarget };

const readRestoreLocation = (agentId: string, { targetPath, targetFolder }: DestinationInput): RestoreLocation => {
	if (agentId === LOCAL_AGENT_ID) {
		if (targetFolder) throw new BadRequestError("Choose a server folder for this restore");
		const target = getVolumeHost().restoreTarget(targetPath);
		return { kind: "server", target, displayTarget: target };
	}

	if (targetPath !== undefined) throw new BadRequestError("Choose a source-machine folder for this restore");
	if (!targetFolder) return { kind: "source-original", target: "/", displayTarget: "/" };

	const { rootId, relativePath } = targetFolder;
	try {
		const target = normalizeTrustedSourceRelativePath(relativePath);
		return {
			kind: "source-folder",
			target,
			targetRootId: rootId,
			displayTarget: target ? `${rootId}/${target}` : rootId,
		};
	} catch (error) {
		throw new BadRequestError(toMessage(error));
	}
};

export const planRestoreDestination = (repository: RestoreRepository, input: DestinationInput): RestoreDestination => {
	const agentId = input.targetAgentId ?? LOCAL_AGENT_ID;
	const agent = requirePlan(getExecutionPlanner().restore(repository, agentId));
	const location = readRestoreLocation(agentId, input);
	return { ...location, agent };
};

const unknownRestoreSourceReason =
	"This snapshot's source is not on this server. Restore the files to a folder on this server, or download them.";

const unverifiedHostedSourceReason =
	"Zerobyte could not verify the original source. Choose an approved folder on the machine that stores this repository.";

const nonPosixRestoreReason =
	"Original location restore is unavailable for this snapshot. Restore it to a custom location instead.";

export const getRestoreBrowsePath = (paths: string[]) =>
	paths.every((path) => path.startsWith("/")) ? findCommonAncestor(paths) : "/";

const getLinkedSchedules = async (repository: RestoreRepository, snapshot: RestoreSnapshot) => {
	if (!snapshot.tags?.length) return [];
	return db.query.backupSchedulesTable.findMany({
		where: { organizationId: repository.organizationId, shortId: { in: snapshot.tags.map(asShortId) } },
		columns: { shortId: true, repositoryId: true },
		with: { volume: { columns: { agentId: true, shortId: true, config: true } } },
	});
};

type LinkedSchedules = Awaited<ReturnType<typeof getLinkedSchedules>>;

const unavailable = (reason: string) => ({ status: "unavailable" as const, reason });

const resolveSource = async (repository: RestoreRepository, snapshot: RestoreSnapshot, schedules: LinkedSchedules) => {
	const hosted = isAgentDisk(repository);
	const agentId = hosted ? repository.agentId : schedules[0]?.volume.agentId;
	if (!agentId) return unavailable("Zerobyte could not link this snapshot to a backup job.");
	if (!hosted && schedules.some((schedule) => schedule.volume.agentId !== agentId)) {
		return unavailable("This snapshot is linked to jobs on different machines.");
	}
	if (agentId === LOCAL_AGENT_ID) return unavailable("This snapshot has no remote source machine.");
	if (!serverHasRuntimeFeature("remoteAgents")) return unavailable("Remote agents are disabled.");
	const plan = getExecutionPlanner().restore(repository, agentId);
	if (Result.isFailure(plan)) {
		return unavailable(
			plan.failure.reason === "incompatible"
				? "The source machine cannot access this type of repository."
				: plan.failure.message,
		);
	}

	const scheduleShortIds = schedules
		.filter((schedule) => schedule.repositoryId === repository.id)
		.map((schedule) => schedule.shortId);
	const verified =
		scheduleShortIds.length > 0 &&
		schedules.every((schedule) => schedule.volume.agentId === agentId) &&
		taskStore.hasCompletedBackupSnapshot({
			organizationId: repository.organizationId,
			scheduleShortIds,
			agentId,
			snapshotId: snapshot.id,
		});
	if (!hosted && !verified) {
		return unavailable("No matching backup run links this snapshot to the current source machine and repository.");
	}

	const agent = await db.query.agentsTable.findFirst({
		where: {
			id: agentId,
			organizationId: repository.organizationId,
			kind: "remote",
			revokedAt: { isNull: true },
		},
		columns: { name: true, capabilities: true },
	});
	if (!agent) return unavailable("The source machine is no longer available in this organization.");

	const roots = restoreRoots(agent.capabilities);
	if (!roots.length) return { status: "setup" as const, name: agent.name };
	if (!allowsRestore("remote", agent.capabilities)) {
		return unavailable(
			"Update the agent and run zerobyte-agent check on the source machine to verify restore isolation.",
		);
	}
	const target = plan.success;
	if (!agentManager.isAgentReady(target.agentId)) return { status: "offline" as const, target, name: agent.name };
	return { status: "available" as const, target, name: agent.name, roots, verified };
};

export const sourceOriginalReason = async ({ agentId, organizationId }: AgentTarget, paths: string[]) => {
	if (!paths.length || paths.some((path) => !path.startsWith("/"))) return nonPosixRestoreReason;
	try {
		const check = await runEffectPromise(
			runFilesystemCommand(agentId, organizationId, { name: "filesystem.checkRestore", paths }),
		);
		return check.result
			? null
			: "The source machine does not allow restoring to these paths. Choose another folder.";
	} catch {
		return "Could not verify the original paths. Check that the agent is up to date or choose another folder.";
	}
};

const serverLocations = (schedules: LinkedSchedules, paths: string[]) => {
	const volumes = schedules.map((schedule) => schedule.volume);
	const managedPaths = volumes.flatMap(({ agentId, config, shortId }) =>
		agentId === LOCAL_AGENT_ID && config ? [getVolumeHost().volumePath({ config, shortId })] : [],
	);
	const uniquePaths = [...new Set(managedPaths)];

	let reason = paths.some((path) => !path.startsWith("/")) ? nonPosixRestoreReason : null;
	if (volumes.some((volume) => volume.config?.readOnly)) {
		reason =
			"Original location restore is unavailable because the source volume is read-only. Restore to a custom location instead.";
	} else if (volumes.some((volume) => volume.agentId !== LOCAL_AGENT_ID)) {
		reason = unknownRestoreSourceReason;
	} else if (uniquePaths.some((root) => paths.some((path) => !isPathWithin(root, path)))) {
		reason =
			"This snapshot was created from paths that do not match its current linked volume. Restore it to a custom location instead.";
	} else if (!volumes.length) {
		reason ??= unknownRestoreSourceReason;
	}
	return {
		displayBasePath: uniquePaths.length === 1 ? (uniquePaths[0] ?? null) : null,
		serverOriginalLocationUnavailableReason: reason,
	};
};

const presentSource = async (
	source: Awaited<ReturnType<typeof resolveSource>>,
	paths: string[],
): Promise<GetSnapshotDetailsDto["restore"]["sourceMachine"]> => {
	if (source.status === "unavailable") return { ...source, name: null, needsSetup: false };
	const name = getSafeMachinePresentationLabel(source.name);
	if (source.status === "setup") {
		return {
			status: "unavailable",
			name: null,
			reason: `${name} has no restore-enabled folders.`,
			needsSetup: true,
		};
	}
	if (source.status === "offline") {
		return {
			status: "unavailable",
			name,
			reason: `${name} is offline. Reconnect it and reload this page.`,
			needsSetup: false,
		};
	}
	return {
		status: "available",
		id: source.target.agentId,
		name,
		roots: source.roots.map(({ id, label }) => ({ id, label: getSafeAllowedLocationLabel(label) })),
		originalLocationUnavailableReason: !source.verified
			? unverifiedHostedSourceReason
			: await sourceOriginalReason(source.target, paths),
	};
};

export const getSnapshotRestorePlan = async (repository: RestoreRepository, snapshot: RestoreSnapshot) => {
	const schedules = await getLinkedSchedules(repository, snapshot);
	const source = await resolveSource(repository, snapshot, schedules);
	return {
		queryBasePath: getRestoreBrowsePath(snapshot.paths),
		...(getExecutionPlanner().hasLocalAccess(repository)
			? serverLocations(schedules, snapshot.paths)
			: {
					displayBasePath: null,
					serverOriginalLocationUnavailableReason: isAgentDisk(repository)
						? "Restore on the machine that stores this repository."
						: "This server does not have access to the repository.",
				}),
		sourceMachine: await presentSource(source, snapshot.paths),
	};
};

export const assertServerOriginalRestoreAllowed = async (repository: RestoreRepository, snapshot: RestoreSnapshot) => {
	const schedules = await getLinkedSchedules(repository, snapshot);
	const { serverOriginalLocationUnavailableReason } = serverLocations(schedules, snapshot.paths);
	if (serverOriginalLocationUnavailableReason) throw new BadRequestError(serverOriginalLocationUnavailableReason);
};

export const assertSourceRestoreAccess = async (
	repository: RestoreRepository,
	snapshot: RestoreSnapshot,
	destination: Exclude<RestoreDestination, { kind: "server" }>,
) => {
	const schedules = await getLinkedSchedules(repository, snapshot);
	const source = await resolveSource(repository, snapshot, schedules);
	if (
		source.status === "unavailable" ||
		source.status === "setup" ||
		source.target.agentId !== destination.agent.agentId
	) {
		throw new BadRequestError("This snapshot cannot be restored on the requested source machine");
	}
	if (source.status === "offline") {
		throw new ServiceUnavailableError("The source machine is offline. Reconnect it before restoring.");
	}
	if (destination.kind === "source-original" && !source.verified)
		throw new BadRequestError(unverifiedHostedSourceReason);
	if (destination.kind === "source-folder" && !source.roots.some((root) => root.id === destination.targetRootId)) {
		throw new BadRequestError("The selected location does not allow restores");
	}
};
