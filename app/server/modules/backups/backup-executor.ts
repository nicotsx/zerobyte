import type { AgentTarget } from "~/server/execution/planner";
import type { BackupSchedule, Volume, Repository } from "../../db/schema";
import { config } from "../../core/config";
import type { BackupRunPayload } from "@zerobyte/contracts/agent-protocol";
import { agentManager, type BackupExecutionProgress, type BackupExecutionResult } from "../agents/agents-manager";
import { assertAgentAccess } from "../repositories/repository-access";
import { prepareRepositoryExecution } from "../repositories/helpers/repository-execution";
import { volumeService } from "../volumes/volume.service";
import { assembleVolumeExecutionSource } from "../volumes/volume-execution-source";

const FUSE_VOLUME_BACKENDS = new Set<Volume["type"]>(["rclone", "sftp", "webdav"]);
const IGNORE_INODE_FLAG = "--ignore-inode";
type BackupExecutionRequest = {
	jobId: string;
	schedule: BackupSchedule;
	volume: Volume;
	repository: Repository;
	target: AgentTarget;
	signal: AbortSignal;
	onProgress: (progress: BackupExecutionProgress) => void;
};

export type { BackupExecutionResult } from "../agents/agents-manager";

const createBackupRunPayload = async ({
	jobId,
	schedule,
	volume,
	repository,
	target: { organizationId },
	signal,
}: BackupExecutionRequest): Promise<BackupRunPayload> => {
	const customResticParams = schedule.customResticParams ?? [];
	const needsIgnoreInode = volume.type !== null && FUSE_VOLUME_BACKENDS.has(volume.type);
	const hasIgnoreInode = customResticParams.includes(IGNORE_INODE_FLAG);
	const executionResticParams =
		needsIgnoreInode && !hasIgnoreInode ? [...customResticParams, IGNORE_INODE_FLAG] : customResticParams;

	if (volume.sourceKind === "managed") {
		const readiness = await volumeService.ensureHealthyVolume(volume, signal);
		if (!readiness.ready) throw new Error(readiness.reason);
	}

	signal.throwIfAborted();
	const source = assembleVolumeExecutionSource(volume);

	return {
		jobId,
		scheduleId: schedule.shortId,
		organizationId,
		source,
		...(await prepareRepositoryExecution(repository)),
		options: {
			oneFileSystem: schedule.oneFileSystem,
			excludePatterns: schedule.excludePatterns,
			excludeIfPresent: schedule.excludeIfPresent,
			includePaths: schedule.includePaths,
			includePatterns: schedule.includePatterns,
			customResticParams: executionResticParams,
			compressionMode: schedule.compressionMode ?? repository.compressionMode ?? "auto",
		},
		webhooks: schedule.backupWebhooks ?? { pre: null, post: null },
		webhookAllowedOrigins: config.runtime === "desktop" ? null : config.webhookAllowedOrigins,
		webhookTimeoutMs: config.webhookTimeout * 1000,
	};
};

export interface BackupExecution {
	execute(request: BackupExecutionRequest): Promise<BackupExecutionResult>;
}

export const backupExecutor: BackupExecution = {
	execute: async (request: BackupExecutionRequest) => {
		request.signal.throwIfAborted();
		const payload = await createBackupRunPayload(request);

		request.signal.throwIfAborted();

		assertAgentAccess(request.repository, request.target.agentId);
		return agentManager.runBackup(request.target.agentId, {
			scheduleId: request.schedule.id,
			payload,
			signal: request.signal,
			onProgress: request.onProgress,
		});
	},
};
