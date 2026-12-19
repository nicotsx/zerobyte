import { expect, test } from "vitest";
import { planBackupTiming } from "../backup-timing";

const schedule = {
	enabled: true,
	cronExpression: "0 * * * *",
	maxRetries: 2,
	retryDelay: 60_000,
	nextBackupAt: 90_000,
	failureRetryCount: 1,
};
const failure = { status: "error", manual: false, schedule, error: "failed" } as const;

test.each([{ enabled: false }, { cronExpression: "15 * * * *" }, { maxRetries: 4 }, { retryDelay: 30_000 }])(
	"a timing edit protects the saved run and retry state %j",
	(edit) => {
		const current = { ...schedule, ...edit, nextBackupAt: 120_000 };
		const started = planBackupTiming(current, { status: "in_progress", schedule }, 0, 90_000);
		expect(started).toEqual({ nextBackupAt: 120_000, failureRetryCount: 1, retry: null });
		for (const event of [
			failure,
			{ ...failure, manual: true },
			{ status: "success", schedule, error: null },
			{ status: "warning", schedule, error: "warning" },
		] as const) {
			expect(planBackupTiming(current, event, 0, 90_000)).toEqual({
				nextBackupAt: 120_000,
				failureRetryCount: 0,
				retry: null,
			});
		}
	},
);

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
	const current = { ...schedule, retryDelay: 30_000 };
	for (const event of [failure, { status: "success", schedule, error: null }] as const) {
		expect(planBackupTiming(current, event, 90_000, 150_000)).toEqual({
			nextBackupAt: 150_000,
			failureRetryCount: 0,
			retry: null,
		});
	}
});
