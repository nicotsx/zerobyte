import { notifyMirrorSyncFailure, recordRejectedMirrorSync } from "../commands/mirror-sync-command";
import { BadRequestError, NotFoundError } from "http-errors-enhanced";
import { logger } from "@zerobyte/core/node";
import type { ResticBackupOutputDto } from "@zerobyte/core/restic";
import type { BackupSchedule, Repository, Volume } from "../../../db/schema";
import { cache, cacheKeys } from "../../../utils/cache";
import { toErrorDetails, toMessage } from "../../../utils/errors";
import { notificationsService } from "../../notifications/notifications.service";
import { getOrganizationId } from "~/server/core/request-context";
import { calculateNextRun } from "../backup.helpers";
import { mirrorQueries, scheduleQueries } from "../backups.queries";
import { commands } from "../commands";
import { getBackupRepositoryCompatibility } from "@zerobyte/contracts/backup-context";

export interface BackupContext {
	schedule: BackupSchedule & { mirrors: { id: string }[] };
	volume: Volume;
	repository: Repository;
	organizationId: string;
}

type ValidationSuccess = {
	type: "success";
	context: BackupContext;
};

type ValidationFailure = {
	type: "failure";
	error: Error;
	partialContext?: Partial<BackupContext>;
};

type ValidationSkipped = {
	type: "skipped";
	reason: string;
};

type ValidationResult = ValidationSuccess | ValidationFailure | ValidationSkipped;

export async function validateBackupExecution(scheduleId: number, manual = false): Promise<ValidationResult> {
	const organizationId = getOrganizationId();
	const result = await scheduleQueries.findById(scheduleId, organizationId);

	if (!result) {
		return { type: "failure", error: new NotFoundError("Backup schedule not found") };
	}

	const { volume, repository, ...schedule } = result;

	if (!schedule.enabled && !manual) {
		logger.info(`Backup schedule ${scheduleId} is disabled. Skipping execution.`);
		return { type: "skipped", reason: "Backup schedule is disabled" };
	}

	if (!volume) {
		return {
			type: "failure",
			error: new NotFoundError("Volume not found"),
			partialContext: { schedule },
		};
	}

	if (!repository) {
		return {
			type: "failure",
			error: new NotFoundError("Repository not found"),
			partialContext: { schedule, volume },
		};
	}

	const compatibility = getBackupRepositoryCompatibility(volume, repository);
	if (!compatibility.compatible) {
		return {
			type: "failure",
			error: new BadRequestError(compatibility.reason),
			partialContext: { schedule, volume, repository },
		};
	}

	return {
		type: "success",
		context: { schedule, volume, repository, organizationId },
	};
}

export async function handleValidationResult(
	scheduleId: number,
	result: ValidationFailure | ValidationSkipped,
	manual: boolean,
) {
	const organizationId = getOrganizationId();

	if (result.type === "skipped") {
		logger.info(`Backup execution for schedule ${scheduleId} was skipped: ${result.reason}`);
		return;
	}

	await handleBackupFailure(scheduleId, organizationId, result.error, manual, result.partialContext);
}

export function emitBackupStarted(ctx: BackupContext, scheduleId: number) {
	logger.info(
		`Starting backup ${ctx.schedule.name} for volume ${ctx.volume.name} to repository ${ctx.repository.name}`,
	);

	notificationsService
		.sendBackupNotification(scheduleId, "start", {
			volumeName: ctx.volume.name,
			repositoryName: ctx.repository.name,
			scheduleName: ctx.schedule.name,
		})
		.catch((error) => {
			logger.error(`Failed to send backup start notification: ${toMessage(error)}`);
		});
}

export async function startPostBackupMirrorSyncs(
	ctx: BackupContext,
	scheduleId: number,
	result: Pick<ResticBackupOutputDto, "snapshot_id"> | null,
) {
	const mirrors = await mirrorQueries.findForCompletedBackup(scheduleId, ctx.organizationId);
	for (const mirror of mirrors) {
		const schedule = mirror.backupSchedule;
		const target = {
			organizationId: ctx.organizationId,
			scheduleId: schedule.id,
			scheduleShortId: schedule.shortId,
			targetDisplayName: schedule.name,
			sourceRepository: ctx.repository,
			mirrorRepository: mirror.repository,
			retentionPolicy: schedule.retentionPolicy,
			customResticParams: schedule.customResticParams ?? [],
		};
		try {
			if (!result?.snapshot_id) {
				throw new Error("Completed backup did not return a snapshot ID for mirror synchronization");
			}

			const snapshotIds: [string] = [result.snapshot_id];
			const plan = { ...target, trigger: "postBackup" as const, snapshotIds };
			if (
				schedule.repositoryId !== ctx.repository.id &&
				!ctx.schedule.mirrors.some((original) => original.id === mirror.repositoryId)
			) {
				const reason = `Primary repository changed during backup. Snapshot ${result.snapshot_id} on ${ctx.repository.name} was not copied to this newly assigned mirror.`;
				recordRejectedMirrorSync(plan, reason);
				continue;
			}
			commands.createMirrorSync(plan).start();
		} catch (error) {
			logger.error(
				`Failed to start mirror sync for schedule ${scheduleId} and repository ${mirror.repository.shortId}: ${toMessage(error)}`,
			);

			notifyMirrorSyncFailure(target, toMessage(error));
		}
	}
}

export async function finalizeSuccessfulBackup(
	ctx: BackupContext,
	exitCode: number,
	result: ResticBackupOutputDto | null,
	warningDetails: string | null,
) {
	const scheduleId = ctx.schedule.id;
	const finalStatus = exitCode === 0 && !warningDetails ? "success" : "warning";

	cache.delByPrefix(cacheKeys.repository.all(ctx.repository.id));

	let nextBackupAt = null;
	if (ctx.schedule.cronExpression) nextBackupAt = calculateNextRun(ctx.schedule.cronExpression);

	await scheduleQueries.updateStatus(scheduleId, ctx.organizationId, {
		lastBackupAt: Date.now(),
		lastBackupStatus: finalStatus,
		lastBackupError: finalStatus === "warning" ? warningDetails : null,
		nextBackupAt,
		failureRetryCount: 0,
	});

	if (finalStatus === "warning") {
		logger.warn(
			`Backup ${ctx.schedule.name} completed with warnings for volume ${ctx.volume.name} to repository ${ctx.repository.name}`,
		);
	} else {
		logger.info(
			`Backup ${ctx.schedule.name} completed successfully for volume ${ctx.volume.name} to repository ${ctx.repository.name}`,
		);
	}

	notificationsService
		.sendBackupNotification(scheduleId, finalStatus, {
			volumeName: ctx.volume.name,
			repositoryName: ctx.repository.name,
			scheduleName: ctx.schedule.name,
			error: finalStatus === "warning" ? (warningDetails ?? undefined) : undefined,
			summary: result ?? undefined,
		})
		.catch((error) => {
			logger.error(`Failed to send backup success notification: ${toMessage(error)}`);
		});
}

export async function handleBackupFailure(
	scheduleId: number,
	organizationId: string,
	error: unknown,
	manual: boolean,
	partialContext?: Partial<BackupContext>,
) {
	const errorMessage = toMessage(error);
	const errorDetails = toErrorDetails(error);
	const failedAt = Date.now();
	const schedule = partialContext?.schedule;
	const currentRetryCount = schedule?.failureRetryCount ?? 0;
	const maxRetries = schedule?.maxRetries ?? 0;
	const nextRetryBackupAt = schedule ? failedAt + schedule.retryDelay : null;
	const nextScheduledBackupAt = schedule?.cronExpression ? calculateNextRun(schedule.cronExpression) : null;
	const hasRetryRemaining = currentRetryCount < maxRetries;
	const retryPrecedesNextSchedule =
		nextRetryBackupAt !== null && nextScheduledBackupAt !== null && nextRetryBackupAt < nextScheduledBackupAt;
	const shouldRetry = !manual && hasRetryRemaining && retryPrecedesNextSchedule;
	const nextBackupAt = shouldRetry ? nextRetryBackupAt : nextScheduledBackupAt;
	const failureRetryCount = shouldRetry ? currentRetryCount + 1 : 0;
	await scheduleQueries.updateStatus(scheduleId, organizationId, {
		lastBackupAt: failedAt,
		lastBackupStatus: "error",
		lastBackupError: errorDetails,
		nextBackupAt: schedule && !manual ? nextBackupAt : undefined,
		failureRetryCount: schedule ? failureRetryCount : undefined,
	});

	if (!schedule || !partialContext?.volume || !partialContext?.repository) {
		return;
	}

	if (shouldRetry) {
		const delayMinutes = Math.round((schedule.retryDelay / (60 * 1000)) * 10) / 10;

		logger.error(
			`Backup ${schedule.name} failed. Scheduling retry ${currentRetryCount + 1}/${maxRetries} for ${delayMinutes} minutes from now: ${errorMessage}`,
		);

		if (partialContext?.volume && partialContext?.repository) {
			notificationsService
				.sendBackupNotification(scheduleId, "failure", {
					volumeName: partialContext.volume.name,
					repositoryName: partialContext.repository.name,
					scheduleName: schedule.name,
					error: `${errorDetails}\n\nRetrying in ${delayMinutes} minutes (attempt ${currentRetryCount + 1}/${maxRetries})`,
				})
				.catch((notifError) => {
					logger.error(`Failed to send backup failure notification: ${toMessage(notifError)}`);
				});
		}

		return;
	}

	const { volume, repository } = partialContext;

	if (manual) {
		logger.error(
			`Manual backup ${schedule.name} failed for volume ${volume.name} to repository ${repository.name}: ${errorMessage}`,
		);
	} else {
		logger.error(
			`Backup ${schedule.name} failed after ${maxRetries} retries for volume ${volume.name} to repository ${repository.name}: ${errorMessage}`,
		);
	}

	let errorNotificationMessage = `${errorDetails}`;
	if (!manual && currentRetryCount > 0) {
		errorNotificationMessage = `${errorDetails}\n\nFailed after ${currentRetryCount} retry attempts.`;
	}

	notificationsService
		.sendBackupNotification(scheduleId, "failure", {
			volumeName: volume.name,
			repositoryName: repository.name,
			scheduleName: schedule.name,
			error: errorNotificationMessage,
		})
		.catch((notifyError) => {
			logger.error(`Failed to send backup failure notification: ${toMessage(notifyError)}`);
		});
}

export async function handleBackupCancellation(
	scheduleId: number,
	organizationId: string,
	message?: string,
	shouldSetLastBackupAt = true,
) {
	await scheduleQueries.updateStatus(scheduleId, organizationId, {
		lastBackupAt: shouldSetLastBackupAt ? Date.now() : undefined,
		lastBackupStatus: "warning",
		lastBackupError: message ?? "Backup was stopped by the user",
		failureRetryCount: 0,
	});
}
