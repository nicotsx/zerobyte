import type { RepositoryBackend } from "@zerobyte/core/restic";

export const BUILT_IN_LOCAL_AGENT_ID = "local";

export type BackupRepositoryCompatibility = { compatible: true; reason: null } | { compatible: false; reason: string };

type RepositoryPlacement = { type: RepositoryBackend; agentId: string };

const REMOTE_REPOSITORY_REASONS: Partial<Record<RepositoryBackend, string>> = {
	local: "Local repositories are only available to sources on this server.",
	rclone: "Rclone repositories use configuration on this server and are unavailable to remote sources.",
};

export const AGENT_REPOSITORY_FOREIGN_SOURCE_REASON =
	"This repository is stored on another machine and only accepts backups from sources on that machine. To back up other machines to the same disk, expose it with rest-server or SFTP and add it as a REST or SFTP repository.";

export const isRemoteSource = (volume: { agentId: string }) => volume.agentId !== BUILT_IN_LOCAL_AGENT_ID;

/** All Restic operations on an agent repository must run on its owning machine. */
export const isAgentRepository = (repository: { agentId: string }) => repository.agentId !== BUILT_IN_LOCAL_AGENT_ID;

export const getBackupRepositoryCompatibility = (
	volume: { agentId: string },
	repository: RepositoryPlacement,
): BackupRepositoryCompatibility => {
	if (isAgentRepository(repository)) {
		return volume.agentId === repository.agentId
			? { compatible: true, reason: null }
			: { compatible: false, reason: AGENT_REPOSITORY_FOREIGN_SOURCE_REASON };
	}

	const reason = isRemoteSource(volume) ? REMOTE_REPOSITORY_REASONS[repository.type] : undefined;

	return reason ? { compatible: false, reason } : { compatible: true, reason: null };
};

export const isAgentMirrorBackend = (backend: RepositoryBackend) =>
	["s3", "r2", "rest", "azure", "gcs", "sftp"].includes(backend);
