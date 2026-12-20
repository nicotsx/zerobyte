import { logger } from "@zerobyte/core/node";
import { ConflictError } from "http-errors-enhanced";
import type { TaskResult } from "~/schemas/tasks";
import type { BackupExecutionProgress } from "../../agents/agents-manager";
import { assertRepositoryExists, repoMutex } from "../../../core/repository-mutex";
import { toMessage } from "../../../utils/errors";
import { createTaskProgressBuffer } from "../../tasks/progress-buffer";
import { runTaskLifecycle, TaskCancelledError, TaskFailedError } from "../../tasks/tasks.lifecycle";
import { taskStore } from "../../tasks/tasks.store";
import { repositoriesService } from "../../repositories/repositories.service";
import { backupExecutor } from "../backup-executor";
import { scheduleQueries } from "../backups.queries";
import type { BackupContext } from "../helpers/backup-lifecycle";
import {
	emitBackupStarted,
	finalizeSuccessfulBackup,
	handleBackupCancellation,
	handleBackupFailure,
	startPostBackupMirrorSyncs,
} from "../helpers/backup-lifecycle";
import { createForgetCommand } from "./forget-command";

type BackupCommandParams = {
	context: BackupContext;
	manual: boolean;
	shutdownSignal?: AbortSignal;
};

type BackupTaskResult = Extract<TaskResult, { kind: "backup" }>;

class BackupDeferred extends TaskCancelledError<BackupTaskResult> {}

const runPostBackupMaintenance = async (ctx: BackupContext) => {
	const scheduleId = ctx.schedule.id;
	const retentionTask = await scheduleQueries
		.findById(scheduleId, ctx.organizationId)
		.then((schedule) => {
			if (!schedule) {
				throw new Error(`Backup schedule ${scheduleId} was not found after backup completion`);
			}

			const plan = {
				organizationId: ctx.organizationId,
				scheduleId: schedule.id,
				scheduleShortId: schedule.shortId,
				targetDisplayName: schedule.name,
				repository: ctx.repository,
				retentionPolicy: schedule.retentionPolicy,
				trigger: "postBackup" as const,
			};
			return createForgetCommand(plan).start();
		})
		.catch((error) => {
			logger.error(`Failed to start retention task for schedule ${scheduleId}: ${toMessage(error)}`);
			return null;
		});

	if (retentionTask) {
		return;
	}

	void repositoriesService.refreshRepositoryStats(ctx.repository.shortId).catch((error) => {
		const repositoryShortId = ctx.repository.shortId;
		const errorMessage = toMessage(error);
		logger.error(
			`Background repository stats refresh failed for schedule ${scheduleId} (${repositoryShortId}): ${errorMessage}`,
		);
	});
};

const executeBackup = async (
	params: BackupCommandParams,
	taskId: string,
	signal: AbortSignal,
	onProgress: (progress: BackupExecutionProgress) => void,
): Promise<BackupTaskResult> => {
	const { context: ctx } = params;
	const executionResult = await backupExecutor.execute({
		jobId: taskId,
		scheduleId: ctx.schedule.id,
		schedule: ctx.schedule,
		volume: ctx.volume,
		repository: ctx.repository,
		organizationId: ctx.organizationId,
		signal,
		onProgress,
	});

	switch (executionResult.status) {
		case "unavailable": {
			if (signal.aborted) {
				throw signal.reason;
			}
			throw new TaskFailedError(toMessage(executionResult.error));
		}
		case "busy":
			signal.throwIfAborted();
			if (params.manual) throw new TaskFailedError(executionResult.error);
			throw new BackupDeferred(executionResult.error);
		case "failed":
			throw new TaskFailedError(toMessage(executionResult.error));
		case "cancelled": {
			if (signal.aborted) {
				throw signal.reason;
			}
			throw new TaskCancelledError(executionResult.message ?? "Backup was stopped by the user");
		}
		case "completed": {
			return {
				kind: "backup",
				exitCode: executionResult.exitCode,
				result: executionResult.result,
				warningDetails: executionResult.warningDetails,
			};
		}
	}
};

export const createBackupCommand = (params: BackupCommandParams) => {
	return {
		start: () => {
			const { context: ctx, manual } = params;
			const scheduleId = ctx.schedule.id;
			const scheduleShortId = ctx.schedule.shortId;

			const taskResource = {
				organizationId: ctx.organizationId,
				kind: "backup" as const,
				resourceType: "backup_schedule" as const,
				resourceId: scheduleShortId,
			};

			if (taskStore.findActiveByResource(taskResource)) {
				throw new ConflictError("Backup is already running for this schedule");
			}

			scheduleQueries.assertExists(ctx.organizationId, scheduleId, scheduleShortId);
			assertRepositoryExists(ctx.repository);

			const task = taskStore.create({
				organizationId: ctx.organizationId,
				resourceType: "backup_schedule",
				resourceId: scheduleShortId,
				targetDisplayName: ctx.schedule.name,
				targetAgentId: ctx.volume.agentId,
				input: {
					kind: "backup",
					scheduleId,
					scheduleShortId,
					manual,
				},
			});

			const progressBuffer = createTaskProgressBuffer(task.id, {
				intervalMs: 500,
				onError: (error) => {
					logger.error(`Failed to persist backup task progress for ${task.id}: ${toMessage(error)}`);
				},
			});

			const scheduleStatusUpdate = scheduleQueries.updateStatus(scheduleId, ctx.organizationId, {
				status: "in_progress",
				schedule: ctx.schedule,
			});

			const completion = runTaskLifecycle<BackupTaskResult>({
				taskId: task.id,
				label: "backup task",
				cancellable: true,
				shutdownSignal: params.shutdownSignal,
				withResources: async (signal, run) => {
					await scheduleStatusUpdate;
					return repoMutex.withShared(ctx.repository, `backup:${ctx.volume.name}`, run, signal);
				},
				onStarted: () => {
					emitBackupStarted(ctx, scheduleId);
				},
				run: async (signal) => {
					const onProgress = (progress: BackupExecutionProgress) => {
						progressBuffer.update({ kind: "backup", progress });
					};

					try {
						return await executeBackup(params, task.id, signal, onProgress);
					} finally {
						progressBuffer.flush();
					}
				},
				beforeFail: async (errorMessage) => {
					await handleBackupFailure(scheduleId, ctx.organizationId, errorMessage, manual, ctx);
				},
				beforeCancel: async (reason) => {
					if (reason instanceof BackupDeferred) {
						await scheduleQueries.updateStatus(scheduleId, ctx.organizationId, {
							status: "deferred",
							schedule: ctx.schedule,
							error: reason.message,
						});
						return;
					}
					await handleBackupCancellation(scheduleId, ctx.organizationId, reason.message);
				},
				onSucceeded: async (_task, result) => {
					await finalizeSuccessfulBackup(ctx, result.exitCode, result.result, result.warningDetails);
					await runPostBackupMaintenance(ctx);
					await startPostBackupMirrorSyncs(ctx, scheduleId, result.result).catch((error) => {
						logger.error(
							`Post-backup mirror synchronization failed for schedule ${scheduleId}: ${toMessage(error)}`,
						);
					});
				},
			}).finally(() => {
				progressBuffer.dispose();
			});

			return { taskId: task.id, status: "started" as const, completion };
		},
	};
};
