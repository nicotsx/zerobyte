import { expect, test } from "vitest";
import { planBackupTiming } from "../backup-timing";

const schedule = {
	timingRevision: 0,
	enabled: true,
	cronExpression: "0 * * * *",
	maxRetries: 2,
	retryDelay: 60_000,
	nextBackupAt: 90_000,
	failureRetryCount: 1,
};
const failure = { status: "error", manual: false, schedule, error: "failed" } as const;

test("changes during execution preserve the edited run and reset retries on completion", () => {
	const current = { ...schedule, timingRevision: 1, nextBackupAt: 120_000 };
	const started = planBackupTiming(current, { status: "in_progress", schedule }, 0, 90_000);
	expect(started).toEqual({ nextBackupAt: 120_000, failureRetryCount: 1, retry: null });
	for (const event of [
		failure,
		{ ...failure, manual: true },
		{ status: "success", schedule, error: null },
		{ status: "warning", schedule, error: "warning" },
		{ status: "deferred", schedule, error: "busy" },
	] as const) {
		expect(planBackupTiming(current, event, 0, 90_000)).toEqual({
			nextBackupAt: 120_000,
			failureRetryCount: 0,
			retry: null,
		});
	}
});

test("a busy agent keeps the scheduled run due without consuming a failure retry", () => {
	const deferred = { status: "deferred", schedule, error: "busy" } as const;
	expect(planBackupTiming(schedule, deferred, 0, 90_000)).toEqual({
		nextBackupAt: null,
		failureRetryCount: 1,
		retry: null,
	});
});

test("uses the saved retry count and gives the scheduled run priority on a tie", () => {
	const current = { ...schedule, failureRetryCount: 0 };
	expect(planBackupTiming(current, failure, 0, 90_000)).toEqual({
		nextBackupAt: 60_000,
		failureRetryCount: 1,
		retry: { attempt: 1, maxRetries: 2, delay: 60_000 },
	});
	expect(planBackupTiming(current, failure, 30_000, 90_000)).toEqual({
		nextBackupAt: 90_000,
		failureRetryCount: 0,
		retry: null,
	});
});

test("completion skips a cron slot that elapsed after a retry policy edit", () => {
	const current = { ...schedule, timingRevision: 1, retryDelay: 30_000 };
	for (const event of [failure, { status: "success", schedule, error: null }] as const) {
		expect(planBackupTiming(current, event, 90_000, 150_000)).toEqual({
			nextBackupAt: 150_000,
			failureRetryCount: 0,
			retry: null,
		});
	}
});

test("successive failures consume the retry budget once per attempt and return to cron", () => {
	const nextRun = 300_000;
	let current = { ...schedule, failureRetryCount: 0, nextBackupAt: nextRun };
	for (const attempt of [1, 2]) {
		const result = planBackupTiming(current, failure, (attempt - 1) * current.retryDelay, nextRun);
		expect(result.retry?.attempt).toBe(attempt);
		expect(result.nextBackupAt).toBe(attempt * current.retryDelay);
		current = { ...current, failureRetryCount: result.failureRetryCount };
	}
	expect(planBackupTiming(current, failure, 120_000, nextRun)).toEqual({
		nextBackupAt: nextRun,
		failureRetryCount: 0,
		retry: null,
	});
});
