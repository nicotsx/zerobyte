import type { BackupSchedule } from "../../db/schema";

type Timing = Pick<BackupSchedule, "cronExpression" | "enabled" | "maxRetries" | "retryDelay">;
type SavedTiming = Timing & Pick<BackupSchedule, "failureRetryCount" | "nextBackupAt">;

export type BackupTransition =
	| { status: "in_progress"; schedule: Timing }
	| { status: "success" | "warning"; schedule: Timing; error: string | null }
	| { status: "error"; schedule: Timing | undefined; error: string; manual: boolean }
	| { status: "cancelled"; error: string; recordTime: boolean };

export const sameTiming = (left: Timing, right: Timing) =>
	left.cronExpression === right.cronExpression &&
	left.enabled === right.enabled &&
	left.maxRetries === right.maxRetries &&
	left.retryDelay === right.retryDelay;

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
	if (!sameTiming(current, transition.schedule)) return transition.status === "in_progress" ? unchanged : finished;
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
