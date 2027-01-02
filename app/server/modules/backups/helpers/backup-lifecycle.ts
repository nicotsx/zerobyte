import { notifyMirrorSyncFailure, recordRejectedMirrorSync } from "../commands/mirror-sync-command";
import { BadRequestError, NotFoundError } from "http-errors-enhanced";
import { logger } from "@zerobyte/core/node";
import type { ResticBackupOutputDto } from "@zerobyte/core/restic";
import type { BackupSchedule, Repository, Volume } from "../../../db/schema";
import { cache, cacheKeys } from "../../../utils/cache";
import { toErrorDetails, toMessage } from "../../../utils/errors";
import { getCompletedBackupOutcome } from "@zerobyte/core/backup-hooks/outcome";
import { notificationsService } from "../../notifications/notifications.service";
import { getOrganizationId } from "~/server/core/request-context";
import { mirrorQueries, scheduleQueries } from "../backups.queries";
import { commands } from "../commands";
import { Result } from "effect";
import { getExecutionPlanner, type AgentTarget } from "~/server/execution/planner";

export interface BackupContext {
	target: AgentTarget;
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

	const plan = getExecutionPlanner().backup(organizationId, volume, repository);
	if (Result.isFailure(plan)) {
		return {
			type: "failure",
			error: new BadRequestError(plan.failure.message),
			partialContext: { schedule, volume, repository },
		};
	}

	return {
		type: "success",
		context: { schedule, volume, repository, organizationId, target: plan.success },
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
	const finalStatus = getCompletedBackupOutcome(exitCode, warningDetails);

	cache.delByPrefix(cacheKeys.repository.all(ctx.repository.id));

	await scheduleQueries.updateStatus(scheduleId, ctx.organizationId, {
		status: finalStatus,
		schedule: ctx.schedule,
		error: finalStatus === "warning" ? warningDetails : null,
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
	const schedule = partialContext?.schedule;
	const retry = await scheduleQueries.updateStatus(scheduleId, organizationId, {
		status: "error",
		schedule,
		error: errorDetails,
		manual,
	});

	if (!schedule || !partialContext?.volume || !partialContext?.repository) {
		return;
	}

	const { volume, repository } = partialContext;
	let errorNotificationMessage = errorDetails;
	if (retry) {
		const delayMinutes = Math.round((retry.delay / 60_000) * 10) / 10;
		const message = `Retrying in ${delayMinutes} minutes (attempt ${retry.attempt}/${retry.maxRetries})`;
		logger.error(`Backup ${schedule.name} failed. ${message}: ${errorMessage}`);
		errorNotificationMessage += `\n\n${message}`;
	} else if (manual) {
		logger.error(
			`Manual backup ${schedule.name} failed for volume ${volume.name} to repository ${repository.name}: ${errorMessage}`,
		);
	} else {
		const count = schedule.failureRetryCount;
		logger.error(
			`Backup ${schedule.name} failed after ${count} retries for volume ${volume.name} to repository ${repository.name}: ${errorMessage}`,
		);
		if (count > 0) errorNotificationMessage += `\n\nFailed after ${count} retry attempts.`;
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
		status: "cancelled",
		recordTime: shouldSetLastBackupAt,
		error: message ?? "Backup was stopped by the user",
	});
}
