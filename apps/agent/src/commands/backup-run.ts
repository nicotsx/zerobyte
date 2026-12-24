import { progressReporter } from "./progress";
import { Effect } from "effect";
import type { BackupRunPayload } from "@zerobyte/contracts/agent-protocol";
import { runBackupLifecycle } from "@zerobyte/core/backup-hooks";
import { logger } from "@zerobyte/core/node";
import { toErrorDetails, toMessage } from "@zerobyte/core/utils";
import type { ControllerCommandContext } from "../context";
import { prepareBackupExecution } from "../backup-execution";

export const handleBackupRunCommand = (context: ControllerCommandContext, payload: BackupRunPayload) => {
	return Effect.gen(function* () {
		const abortController = new AbortController();

		const run = Effect.gen(function* () {
			yield* logger.effect.info(`Starting backup ${payload.jobId} for schedule ${payload.scheduleId}`);

			const sendCancelled = (message?: string) => {
				return context.send({
					type: "backup.cancelled",
					payload: {
						jobId: payload.jobId,
						scheduleId: payload.scheduleId,
						message: message ?? "Backup was cancelled",
					},
				});
			};

			yield* context.send({
				type: "backup.started",
				payload: {
					jobId: payload.jobId,
					scheduleId: payload.scheduleId,
				},
			});

			const report = yield* progressReporter(context);

			const execution = yield* prepareBackupExecution(context, payload, abortController.signal, (progress) => {
				report({
					type: "backup.progress",
					payload: {
						jobId: payload.jobId,
						scheduleId: payload.scheduleId,
						progress,
					},
				});
			});

			const backupResult = yield* runBackupLifecycle({
				...execution,
				jobId: payload.jobId,
				scheduleId: payload.scheduleId,
				organizationId: payload.organizationId,
				webhooks: payload.webhooks,
				webhookAllowedOrigins: payload.webhookAllowedOrigins,
				webhookTimeoutMs: payload.webhookTimeoutMs,
				signal: abortController.signal,
			});

			switch (backupResult.status) {
				case "completed":
					yield* context.send({
						type: "backup.completed",
						payload: {
							jobId: payload.jobId,
							scheduleId: payload.scheduleId,
							exitCode: backupResult.exitCode,
							result: backupResult.result,
							warningDetails: backupResult.warningDetails ?? undefined,
						},
					});
					return;
				case "failed":
					yield* context.send({
						type: "backup.failed",
						payload: {
							jobId: payload.jobId,
							scheduleId: payload.scheduleId,
							error: toMessage(backupResult.error),
							errorDetails: backupResult.error,
						},
					});
					return;
				case "cancelled":
					yield* sendCancelled(backupResult.message);
					return;
			}
		}).pipe(
			Effect.catch((error) => {
				if (abortController.signal.aborted) {
					return context.send({
						type: "backup.cancelled",
						payload: {
							jobId: payload.jobId,
							scheduleId: payload.scheduleId,
							message: "Backup was cancelled",
						},
					});
				}

				const errorDetails = toErrorDetails(error);

				return context.send({
					type: "backup.failed",
					payload: {
						jobId: payload.jobId,
						scheduleId: payload.scheduleId,
						error: errorDetails,
						errorDetails,
					},
				});
			}),
		);

		yield* context.startJob(
			payload.jobId,
			{
				kind: "backup",
				scheduleId: payload.scheduleId,
				abortController,
			},
			run,
		);
	}).pipe(
		Effect.catchTag(["UpdateCommitting", "BackupScheduleBusy", "JobAlreadyRunning"], (error) =>
			context.send({
				type: "backup.failed",
				payload: {
					jobId: payload.jobId,
					scheduleId: payload.scheduleId,
					error: error.message,
				},
			}),
		),
		Effect.asVoid,
	);
};
