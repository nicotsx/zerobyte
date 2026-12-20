import { logger } from "@zerobyte/core/node";
import type { AgentManagerEvent } from "./registry";
import type { ResticBackupOutputDto } from "@zerobyte/core/restic";
import {
	BACKUP_SCHEDULE_BUSY_MESSAGE,
	type BackupProgressPayload,
	type RestoreCompletedPayload,
	type RestoreProgressPayload,
} from "@zerobyte/contracts/agent-protocol";

export type BackupExecutionProgress = BackupProgressPayload["progress"];
export type BackupExecutionResult =
	| { status: "unavailable"; error: Error }
	| {
			status: "completed";
			exitCode: number;
			result: ResticBackupOutputDto | null;
			warningDetails: string | null;
	  }
	| { status: "busy"; error: string }
	| { status: "failed"; error: string }
	| { status: "cancelled"; message?: string };
export type RestoreExecutionProgress = RestoreProgressPayload["progress"];
export type RestoreExecutionResult =
	| { status: "unavailable"; error: Error }
	| { status: "completed"; result: RestoreCompletedPayload["result"] }
	| { status: "failed"; error: string }
	| { status: "cancelled"; message?: string };

type ActiveBackupRun = {
	readonly agentId: string;
	readonly scheduleId: number;
	readonly jobId: string;
	readonly scheduleShortId: string;
	started: boolean;
	onProgress: (progress: BackupExecutionProgress) => void;
	resolve: (result: BackupExecutionResult) => void;
	cancellationRequested: boolean;
};

type ActiveRestoreRun = {
	readonly agentId: string;
	readonly restoreId: string;
	onProgress: (progress: RestoreExecutionProgress) => void;
	resolve: (result: RestoreExecutionResult) => void;
	cancellationRequested: boolean;
};

export const createActiveRuns = () => {
	const activeBackupsByScheduleId = new Map<number, ActiveBackupRun>();
	const activeBackupsByJobId = new Map<string, ActiveBackupRun>();
	const activeRestoresByRestoreId = new Map<string, ActiveRestoreRun>();

	const registerBackup = (backup: Omit<ActiveBackupRun, "resolve" | "cancellationRequested" | "started">) => {
		if (activeBackupsByScheduleId.has(backup.scheduleId) || activeBackupsByJobId.has(backup.jobId)) {
			throw new Error(`Backup already active for schedule ${backup.scheduleId} or job ${backup.jobId}`);
		}

		const { promise, resolve } = Promise.withResolvers<BackupExecutionResult>();
		const run = { ...backup, resolve, cancellationRequested: false, started: false };
		activeBackupsByScheduleId.set(run.scheduleId, run);
		activeBackupsByJobId.set(run.jobId, run);
		return promise;
	};

	const registerRestore = (restore: Omit<ActiveRestoreRun, "resolve" | "cancellationRequested">) => {
		if (activeRestoresByRestoreId.has(restore.restoreId)) {
			throw new Error(`Restore ${restore.restoreId} already active`);
		}

		const { promise, resolve } = Promise.withResolvers<RestoreExecutionResult>();
		activeRestoresByRestoreId.set(restore.restoreId, { ...restore, resolve, cancellationRequested: false });
		return promise;
	};

	const hasActiveBackup = (agentId: string) => {
		for (const run of activeBackupsByScheduleId.values()) {
			if (run.agentId === agentId) return true;
		}
		return false;
	};

	const clearActiveBackupRun = (jobId: string) => {
		const run = activeBackupsByJobId.get(jobId);
		if (!run) return;
		activeBackupsByJobId.delete(jobId);
		activeBackupsByScheduleId.delete(run.scheduleId);
	};

	const resolveActiveBackupRun = (run: ActiveBackupRun, result: BackupExecutionResult) => {
		clearActiveBackupRun(run.jobId);
		run.resolve(result);
	};

	const clearActiveRestoreRun = (restoreId: string) => activeRestoresByRestoreId.delete(restoreId);

	const resolveActiveRestoreRun = (run: ActiveRestoreRun, result: RestoreExecutionResult) => {
		clearActiveRestoreRun(run.restoreId);
		run.resolve(result);
	};

	const cancelActiveBackupRunsForAgent = (agentId: string, message: string) => {
		for (const run of activeBackupsByScheduleId.values()) {
			if (run.agentId === agentId) resolveActiveBackupRun(run, { status: "cancelled", message });
		}
	};

	const cancelActiveRestoreRunsForAgent = (agentId: string, message: string) => {
		for (const run of activeRestoresByRestoreId.values()) {
			if (run.agentId === agentId) resolveActiveRestoreRun(run, { status: "cancelled", message });
		}
	};

	const getActiveBackupRun = (jobId: string, scheduleId: string, eventName: string, agentId: string) => {
		const activeBackupRun = activeBackupsByJobId.get(jobId);
		if (!activeBackupRun) {
			logger.warn(`Received ${eventName} for unknown job ${jobId} from agent ${agentId}`);
			return null;
		}

		if (activeBackupRun.scheduleShortId !== scheduleId) {
			logger.warn(
				`Ignoring ${eventName} for job ${jobId} due to schedule mismatch ${scheduleId} from agent ${agentId}`,
			);
			return null;
		}

		if (activeBackupRun.agentId !== agentId) {
			logger.warn(`Ignoring ${eventName} for job ${jobId} from unexpected agent ${agentId}`);
			return null;
		}

		return activeBackupRun;
	};

	const getActiveRestoreRun = (restoreId: string, eventName: string, agentId: string) => {
		const activeRestoreRun = activeRestoresByRestoreId.get(restoreId);
		if (!activeRestoreRun) {
			logger.warn(`Received ${eventName} for unknown restore ${restoreId} from agent ${agentId}`);
			return null;
		}

		if (activeRestoreRun.agentId !== agentId) {
			logger.warn(`Ignoring ${eventName} for restore ${restoreId} from unexpected agent ${agentId}`);
			return null;
		}

		return activeRestoreRun;
	};

	const handleAgentManagerEvent = (event: AgentManagerEvent) => {
		switch (event.type) {
			case "agent.disconnected": {
				cancelActiveBackupRunsForAgent(
					event.agentId,
					"The connection to the backup agent was lost. Restart the backup to ensure it completes.",
				);
				cancelActiveRestoreRunsForAgent(
					event.agentId,
					"The connection to the restore agent was lost. Restart the restore to ensure it completes.",
				);
				break;
			}
			case "backup.started":
			case "backup.progress": {
				const activeBackupRun = getActiveBackupRun(
					event.payload.jobId,
					event.payload.scheduleId,
					event.type,
					event.agentId,
				);
				if (!activeBackupRun) {
					break;
				}

				activeBackupRun.started = true;
				if (event.type === "backup.progress") activeBackupRun.onProgress(event.payload.progress);
				break;
			}
			case "backup.completed": {
				const activeBackupRun = getActiveBackupRun(
					event.payload.jobId,
					event.payload.scheduleId,
					event.type,
					event.agentId,
				);
				if (!activeBackupRun) {
					break;
				}

				resolveActiveBackupRun(activeBackupRun, {
					status: "completed",
					exitCode: event.payload.exitCode,
					result: event.payload.result,
					warningDetails: event.payload.warningDetails ?? null,
				});
				break;
			}
			case "backup.failed": {
				const activeBackupRun = getActiveBackupRun(
					event.payload.jobId,
					event.payload.scheduleId,
					event.type,
					event.agentId,
				);
				if (!activeBackupRun) {
					break;
				}

				const busy =
					!activeBackupRun.started &&
					event.payload.errorDetails === undefined &&
					event.payload.error === BACKUP_SCHEDULE_BUSY_MESSAGE;
				resolveActiveBackupRun(activeBackupRun, {
					status: busy ? "busy" : "failed",
					error: event.payload.errorDetails ?? event.payload.error,
				});
				break;
			}
			case "backup.cancelled": {
				const activeBackupRun = getActiveBackupRun(
					event.payload.jobId,
					event.payload.scheduleId,
					event.type,
					event.agentId,
				);
				if (!activeBackupRun) {
					break;
				}

				resolveActiveBackupRun(activeBackupRun, {
					status: "cancelled",
					message: activeBackupRun.cancellationRequested ? undefined : event.payload.message,
				});
				break;
			}
			case "restore.started": {
				getActiveRestoreRun(event.payload.restoreId, event.type, event.agentId);
				break;
			}
			case "restore.progress": {
				const activeRestoreRun = getActiveRestoreRun(event.payload.restoreId, event.type, event.agentId);
				if (!activeRestoreRun) {
					break;
				}

				activeRestoreRun.onProgress(event.payload.progress);
				break;
			}
			case "restore.completed": {
				const activeRestoreRun = getActiveRestoreRun(event.payload.restoreId, event.type, event.agentId);
				if (!activeRestoreRun) {
					break;
				}

				resolveActiveRestoreRun(activeRestoreRun, {
					status: "completed",
					result: event.payload.result,
				});
				break;
			}
			case "restore.failed": {
				const activeRestoreRun = getActiveRestoreRun(event.payload.restoreId, event.type, event.agentId);
				if (!activeRestoreRun) {
					break;
				}

				resolveActiveRestoreRun(activeRestoreRun, {
					status: "failed",
					error: event.payload.errorDetails ?? event.payload.error,
				});
				break;
			}
			case "restore.cancelled": {
				const activeRestoreRun = getActiveRestoreRun(event.payload.restoreId, event.type, event.agentId);
				if (!activeRestoreRun) {
					break;
				}

				resolveActiveRestoreRun(activeRestoreRun, {
					status: "cancelled",
					message: activeRestoreRun.cancellationRequested ? undefined : event.payload.message,
				});
				break;
			}
		}
	};

	return {
		registerBackup,
		registerRestore,
		hasActiveBackup,
		findBackup: (scheduleId: number) => activeBackupsByScheduleId.get(scheduleId),
		findRestore: (restoreId: string) => activeRestoresByRestoreId.get(restoreId),
		clearActiveBackupRun,
		clearActiveRestoreRun,
		handleAgentManagerEvent,
	};
};
