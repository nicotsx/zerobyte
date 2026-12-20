import { scheduleQueries } from "../backups.queries";
import { withRepositoryRestic } from "~/server/modules/repositories/repository-restic";
import { ConflictError } from "http-errors-enhanced";
import { logger } from "@zerobyte/core/node";
import type { RetentionPolicy } from "@zerobyte/core/restic";
import type { Repository } from "~/server/db/schema";
import type { TaskResult } from "~/schemas/tasks";
import { assertRepositoryExists, repoMutex } from "../../../core/repository-mutex";
import { cache, cacheKeys } from "../../../utils/cache";
import { runEffectPromise, toMessage } from "../../../utils/errors";
import { runTaskLifecycle, TaskCancelledError } from "../../tasks/tasks.lifecycle";
import { createTaskProgressBuffer } from "../../tasks/progress-buffer";
import { taskStore } from "../../tasks/tasks.store";
import { notificationsService } from "../../notifications/notifications.service";
import { executeForget } from "../helpers/backup-maintenance";

type MirrorSyncPlan = {
	organizationId: string;
	scheduleId: number;
	scheduleShortId: string;
	targetDisplayName: string;
	sourceRepository: Repository;
	mirrorRepository: Repository;
	retentionPolicy: RetentionPolicy | null;
	customResticParams: string[];
	snapshotIds?: string[];
};

type ManualMirrorSyncPlan = MirrorSyncPlan & { trigger: "manual" };
type PostBackupMirrorSyncPlan = Omit<MirrorSyncPlan, "snapshotIds"> & {
	trigger: "postBackup";
	snapshotIds: [string, ...string[]];
};
type MirrorSyncExecutionPlan = ManualMirrorSyncPlan | PostBackupMirrorSyncPlan;

type MirrorSyncTaskResult = Extract<TaskResult, { kind: "mirrorSync" }>;

const getTaskResource = (plan: MirrorSyncExecutionPlan) => ({
	organizationId: plan.organizationId,
	kind: "mirrorSync" as const,
	resourceType: "backup_schedule" as const,
	resourceId: plan.scheduleShortId,
	operationKey: plan.mirrorRepository.shortId,
});

const getTaskSnapshotIds = (organizationId: string, taskId: string) => {
	const task = taskStore.findById({ organizationId, taskId });
	if (!task || task.input.kind !== "mirrorSync") {
		throw new Error(`Mirror sync task ${taskId} was not found`);
	}

	return task.input.snapshotIds;
};

const copySnapshots = async (
	plan: MirrorSyncExecutionPlan,
	taskId: string,
	signal: AbortSignal,
	progressBuffer: ReturnType<typeof createTaskProgressBuffer>,
) => {
	logger.info(`Syncing snapshots to mirror repository: ${plan.mirrorRepository.name}`);
	progressBuffer.update({ kind: "mirrorSync", phase: "preparing", message: null });
	try {
		const { sourceRepository, mirrorRepository, organizationId } = plan;
		if (sourceRepository.organizationId !== organizationId)
			throw new Error("Mirror source belongs to another organization.");
		const snapshotIds = getTaskSnapshotIds(plan.organizationId, taskId);
		progressBuffer.update({ kind: "mirrorSync", phase: "copying", message: null });
		await runEffectPromise(
			withRepositoryRestic(sourceRepository, (ops) =>
				ops.copy(mirrorRepository, {
					tag: plan.scheduleShortId,
					snapshotIds,
					customResticParams: plan.customResticParams,
					signal,
					onMessage: (message) => {
						if (message.trim().length > 0) {
							progressBuffer.update({ kind: "mirrorSync", phase: "copying", message });
						}
					},
				}),
			),
		);
	} finally {
		progressBuffer.flush();
		cache.delByPrefix(cacheKeys.repository.all(plan.mirrorRepository.id));
	}
};

const executeMirrorSync = async (
	plan: MirrorSyncExecutionPlan,
	taskId: string,
	signal: AbortSignal,
	start: () => Promise<void>,
): Promise<MirrorSyncTaskResult> => {
	const progressBuffer = createTaskProgressBuffer(taskId, {
		intervalMs: 500,
		onError: (error) => {
			logger.error(`Failed to persist mirror sync progress for ${taskId}: ${toMessage(error)}`);
		},
	});

	try {
		await repoMutex.withMany(
			[
				{
					repository: plan.sourceRepository,
					type: "shared",
					operation: `mirror_sync_source:${taskId}`,
				},
				{
					repository: plan.mirrorRepository,
					type: "exclusive",
					operation: `mirror_sync:${taskId}`,
				},
			],
			async () => {
				await start();
				await copySnapshots(plan, taskId, signal, progressBuffer);
			},
			signal,
		);

		signal.throwIfAborted();

		if (plan.retentionPolicy) {
			progressBuffer.update({ kind: "mirrorSync", phase: "retention", message: null });
			progressBuffer.flush();
			try {
				await executeForget({
					repository: plan.mirrorRepository,
					retentionPolicy: plan.retentionPolicy,
					tag: plan.scheduleShortId,
					signal,
				});
			} catch (error) {
				if (signal.aborted) {
					throw error;
				}

				const errorMessage = toMessage(error);
				logger.error(
					`Mirror retention maintenance failed for repository ${plan.mirrorRepository.name}: ${errorMessage}`,
				);
			}
		}

		signal.throwIfAborted();
		logger.info(`Successfully synced snapshots to mirror repository: ${plan.mirrorRepository.name}`);
		return { kind: "mirrorSync" };
	} catch (error) {
		if (signal.aborted) {
			logger.info(`Mirror sync cancelled for repository ${plan.mirrorRepository.name}`);
			throw new TaskCancelledError("Mirror sync was cancelled");
		}

		throw error;
	} finally {
		progressBuffer.flush();
		progressBuffer.dispose();
	}
};

const mergeIntoQueuedTask = (plan: PostBackupMirrorSyncPlan) => {
	const taskResource = getTaskResource(plan);
	const queuedTask = taskStore.findQueuedByResource(taskResource);
	if (!queuedTask || queuedTask.input.kind !== "mirrorSync") {
		return null;
	}
	if (queuedTask.input.sourceRepositoryId !== plan.sourceRepository.id) {
		return null;
	}

	const existingSnapshotIds = queuedTask.input.snapshotIds ?? [];
	const incomingSnapshotIds = plan.snapshotIds;
	const snapshotIds = [...new Set([...existingSnapshotIds, ...incomingSnapshotIds])];
	const input = { ...queuedTask.input, snapshotIds };
	return taskStore.updateQueuedInput(queuedTask.id, input);
};

const createMirrorSyncTask = (plan: MirrorSyncExecutionPlan) => {
	const taskResource = getTaskResource(plan);
	return taskStore.create({
		organizationId: plan.organizationId,
		resourceType: taskResource.resourceType,
		resourceId: taskResource.resourceId,
		targetDisplayName: plan.targetDisplayName,
		operationKey: taskResource.operationKey,
		input: {
			kind: "mirrorSync",
			scheduleId: plan.scheduleId,
			scheduleShortId: plan.scheduleShortId,
			sourceRepositoryId: plan.sourceRepository.id,
			mirrorRepositoryId: plan.mirrorRepository.shortId,
			snapshotIds: plan.snapshotIds,
		},
	});
};

export const notifyMirrorSyncFailure = (plan: MirrorSyncPlan, error: string) => {
	notificationsService
		.sendMirrorSyncFailureNotification(plan.scheduleId, {
			scheduleName: plan.targetDisplayName,
			sourceRepositoryName: plan.sourceRepository.name,
			mirrorRepositoryName: plan.mirrorRepository.name,
			error,
		})
		.catch((notificationError) => {
			logger.error(`Failed to send mirror sync failure notification: ${toMessage(notificationError)}`);
		});
};

export const recordRejectedMirrorSync = (plan: PostBackupMirrorSyncPlan, reason: string) => {
	const task = createMirrorSyncTask(plan);
	taskStore.fail(task.id, reason);
	notifyMirrorSyncFailure(plan, reason);
};

export function createMirrorSyncCommand(plan: ManualMirrorSyncPlan): {
	start: () => { taskId: string; status: "started" };
};
export function createMirrorSyncCommand(plan: PostBackupMirrorSyncPlan): {
	start: () => { taskId: string; status: "started" | "queued" };
};
export function createMirrorSyncCommand(plan: MirrorSyncExecutionPlan) {
	return {
		start: () => {
			if (plan.trigger === "manual" && taskStore.findActiveByResource(getTaskResource(plan))) {
				throw new ConflictError("Mirror is already syncing");
			}

			if (plan.trigger === "postBackup") {
				const queuedTask = mergeIntoQueuedTask(plan);
				if (queuedTask) {
					return { taskId: queuedTask.id, status: "queued" as const };
				}
			}

			scheduleQueries.assertExists(plan.organizationId, plan.scheduleId, plan.scheduleShortId);
			assertRepositoryExists(plan.sourceRepository);
			assertRepositoryExists(plan.mirrorRepository);

			const task = createMirrorSyncTask(plan);

			void runTaskLifecycle({
				taskId: task.id,
				label: "mirror sync task",
				cancellable: true,
				runQueued: (signal, start) => executeMirrorSync(plan, task.id, signal, start),

				beforeFail: (error) => notifyMirrorSyncFailure(plan, error),
			});

			return { taskId: task.id, status: "started" as const };
		},
	};
}
