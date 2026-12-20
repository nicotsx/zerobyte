import type { RepositoryBackend } from "@zerobyte/core/restic";

export const BUILT_IN_LOCAL_AGENT_ID = "local";

export type BackupRepositoryCompatibility = { compatible: true; reason: null } | { compatible: false; reason: string };

export type RepositoryPlacement = { type: RepositoryBackend; agentId: string; allowedAgentIds: readonly string[] };

export type RepositoryLocation =
	| { kind: "server-disk" }
	| { kind: "agent-disk"; agentId: string }
	| { kind: "network"; backend: Exclude<RepositoryBackend, "local"> };

export const AGENT_REPOSITORY_FOREIGN_SOURCE_REASON =
	"This repository is stored on another machine and only accepts backups from sources on that machine. To back up other machines to the same disk, expose it with rest-server or SFTP and add it as a REST or SFTP repository.";

export const isRemoteSource = (volume: { agentId: string }) => volume.agentId !== BUILT_IN_LOCAL_AGENT_ID;

export const isAgentRepository = (repository: { agentId: string }) => repository.agentId !== BUILT_IN_LOCAL_AGENT_ID;

export const isAgentDisk = (repository: RepositoryPlacement) =>
	repository.type === "local" && isAgentRepository(repository);

export const isSharedRepositoryBackend = (backend: RepositoryBackend) =>
	["s3", "r2", "rest", "azure", "gcs", "sftp"].includes(backend);

export const repositoryAgentIds = (repository: RepositoryPlacement): readonly string[] =>
	isSharedRepositoryBackend(repository.type) ? repository.allowedAgentIds : [repository.agentId];

export const hasServerAccess = (repository: RepositoryPlacement) =>
	repositoryAgentIds(repository).includes(BUILT_IN_LOCAL_AGENT_ID);

export const INVALID_AGENT_REPOSITORY_REASON = "Only disk repositories can belong to a remote machine.";

export const getRepositoryLocation = (repository: RepositoryPlacement): RepositoryLocation | null => {
	if (isAgentDisk(repository)) return { kind: "agent-disk", agentId: repository.agentId };
	if (isAgentRepository(repository)) return null;
	return repository.type === "local" ? { kind: "server-disk" } : { kind: "network", backend: repository.type };
};

export const getBackupRepositoryCompatibility = (
	volume: { agentId: string },
	repository: RepositoryPlacement,
): BackupRepositoryCompatibility => {
	const location = getRepositoryLocation(repository);
	if (!location) return { compatible: false, reason: INVALID_AGENT_REPOSITORY_REASON };
	if (location.kind === "agent-disk") {
		return volume.agentId === location.agentId
			? { compatible: true, reason: null }
			: { compatible: false, reason: AGENT_REPOSITORY_FOREIGN_SOURCE_REASON };
	}

	if (
		location.kind === "network" &&
		isSharedRepositoryBackend(location.backend) &&
		!repository.allowedAgentIds.includes(volume.agentId)
	) {
		return { compatible: false, reason: "This machine does not have access to the repository." };
	}
	if (!isRemoteSource(volume)) return { compatible: true, reason: null };
	if (location.kind === "server-disk") {
		return { compatible: false, reason: "Local repositories are only available to sources on this server." };
	}
	if (location.backend === "rclone") {
		return {
			compatible: false,
			reason: "Rclone repositories use configuration on this server and are unavailable to remote sources.",
		};
	}
	return { compatible: true, reason: null };
};
