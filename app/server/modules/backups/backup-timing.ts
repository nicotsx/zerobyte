import type { BackupSchedule } from "../../db/schema";

export const isBackupDue = (
	schedule: Pick<BackupSchedule, "enabled" | "lastBackupStatus" | "nextBackupAt">,
	now: number,
) =>
	schedule.enabled &&
	schedule.lastBackupStatus !== "in_progress" &&
	(schedule.nextBackupAt === null || schedule.nextBackupAt <= now);

type TimingRevision = Pick<BackupSchedule, "timingRevision">;
type SavedTiming = TimingRevision &
	Pick<BackupSchedule, "enabled" | "maxRetries" | "retryDelay" | "failureRetryCount" | "nextBackupAt">;

export type BackupTransition =
	| { status: "in_progress"; schedule: TimingRevision }
	| { status: "deferred"; schedule: TimingRevision; error: string }
	| { status: "success" | "warning"; schedule: TimingRevision; error: string | null }
	| { status: "error"; schedule: TimingRevision | undefined; error: string; manual: boolean }
	| { status: "cancelled"; error: string; recordTime: boolean };

export function planBackupTiming(
	current: SavedTiming,
	transition: BackupTransition,
	now: number,
	nextRun: number | null,
) {
	const unchanged = { nextBackupAt: current.nextBackupAt, failureRetryCount: current.failureRetryCount, retry: null };
	const nextBackupAt = current.nextBackupAt !== null && current.nextBackupAt <= now ? nextRun : current.nextBackupAt;
	const finished = { nextBackupAt, failureRetryCount: 0, retry: null };
	if (transition.status === "cancelled") return finished;
	if (!transition.schedule) return unchanged;
	if (current.timingRevision !== transition.schedule.timingRevision) {
		return transition.status === "in_progress" ? unchanged : finished;
	}
	if (transition.status === "deferred") return { ...unchanged, nextBackupAt: null };
	if (transition.status === "in_progress") return { ...unchanged, nextBackupAt: nextRun };
	if (transition.status === "error" && transition.manual) return finished;
	const retryAt = now + current.retryDelay;
	if (
		transition.status === "error" &&
		current.enabled &&
		current.failureRetryCount < current.maxRetries &&
		nextRun !== null &&
		retryAt < nextRun
	) {
		const attempt = current.failureRetryCount + 1;
		return {
			nextBackupAt: retryAt,
			failureRetryCount: attempt,
			retry: { attempt, maxRetries: current.maxRetries, delay: current.retryDelay },
		};
	}
	return { nextBackupAt: nextRun, failureRetryCount: 0, retry: null };
}
