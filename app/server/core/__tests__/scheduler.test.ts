import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { logger } from "@zerobyte/core/node";
import { Job, type JobContext, Scheduler } from "../scheduler";

let scheduler: Scheduler;

const flushMicrotasks = async () => {
	await Promise.resolve();
};

const mockTimeZone = (timeZone: string) => {
	// oxlint-disable-next-line typescript/unbound-method
	const resolvedOptions = Intl.DateTimeFormat.prototype.resolvedOptions;
	return vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (
		this: Intl.DateTimeFormat,
	) {
		return { ...resolvedOptions.call(this), timeZone };
	});
};

describe("Scheduler", () => {
	beforeEach(() => {
		scheduler = new Scheduler();
	});

	afterEach(async () => {
		await scheduler.stop();
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	test("shutdown waits for running ticks before draining dispatched work", async () => {
		vi.useFakeTimers({ now: new Date("2026-03-08T00:00:00.000Z") });
		const tick = Promise.withResolvers<void>();
		const task = Promise.withResolvers<void>();
		const onAbort = vi.fn();
		const started = vi.fn();

		class SlowJob extends Job {
			async run({ signal }: JobContext) {
				signal.addEventListener("abort", onAbort);
				await tick.promise;
			}
		}

		class DispatchJob extends Job {
			async run({ track }: JobContext) {
				started();
				track(task.promise);
			}
		}

		scheduler.build(SlowJob).schedule("* * * * *");
		scheduler.build(DispatchJob).schedule("* * * * *");
		await vi.advanceTimersByTimeAsync(120_000);
		const stopped = vi.fn();
		const ticksDone = vi.fn();
		const stoppedTicks = scheduler.stop().then(ticksDone);
		const stopping = stoppedTicks.then(() => scheduler.drain()).then(stopped);
		try {
			expect(onAbort).toHaveBeenCalledOnce();
			expect(vi.getTimerCount()).toBe(0);
			expect(() => scheduler.build(DispatchJob).schedule("* * * * *")).toThrow();
			await vi.advanceTimersByTimeAsync(60_000);
			expect(started).toHaveBeenCalledTimes(2);
			expect(ticksDone).not.toHaveBeenCalled();
			expect(stopped).not.toHaveBeenCalled();
			tick.resolve();
			await stoppedTicks;
			expect(stopped).not.toHaveBeenCalled();
		} finally {
			tick.resolve();
			task.resolve();
			await stopping;
		}
		expect(stopped).toHaveBeenCalledOnce();
	});

	test("keeps future cron ticks armed while a job is still running", async () => {
		vi.useFakeTimers({ now: new Date("2026-03-08T00:00:00.000Z") });

		let runCount = 0;
		let releaseRun: (() => void) | undefined;
		const warn = vi.spyOn(logger, "warn");

		class TestJob extends Job {
			async run() {
				runCount += 1;
				await new Promise<void>((resolve) => {
					releaseRun = resolve;
				});
			}
		}

		scheduler.build(TestJob).schedule("* * * * *");

		expect(vi.getTimerCount()).toBe(1);

		vi.advanceTimersByTime(60_000);
		await flushMicrotasks();

		expect(runCount).toBe(1);
		expect(vi.getTimerCount()).toBe(1);

		vi.advanceTimersByTime(60_000);
		await flushMicrotasks();

		expect(runCount).toBe(1);
		expect(warn).toHaveBeenCalledWith("Skipping overlapping run for job TestJob");
		expect(vi.getTimerCount()).toBe(1);

		releaseRun?.();
		await flushMicrotasks();
	});

	test("throws for invalid cron expressions instead of retrying with a fallback timer", () => {
		vi.useFakeTimers({ now: new Date("2026-03-08T00:00:00.000Z") });

		class InvalidCronJob extends Job {
			async run() {
				return;
			}
		}

		expect(() => scheduler.build(InvalidCronJob).schedule("not a cron")).toThrow();
		expect(vi.getTimerCount()).toBe(0);
	});

	test("uses the local timezone instead of UTC when arming the next run", async () => {
		mockTimeZone("America/New_York");
		vi.useFakeTimers({ now: new Date("2026-01-15T04:59:00.000Z") });

		let runCount = 0;

		class MidnightJob extends Job {
			async run() {
				runCount += 1;
			}
		}

		scheduler.build(MidnightJob).schedule("0 0 * * *");

		vi.advanceTimersByTime(59_000);
		await flushMicrotasks();
		expect(runCount).toBe(0);

		vi.advanceTimersByTime(1_000);
		await flushMicrotasks();
		expect(runCount).toBe(1);
	});

	test("runs skipped-hour cron expressions once when daylight saving time jumps forward", async () => {
		mockTimeZone("America/New_York");
		vi.useFakeTimers({ now: new Date("2026-03-08T06:59:00.000Z") });

		let runCount = 0;

		class SpringForwardJob extends Job {
			async run() {
				runCount += 1;
			}
		}

		scheduler.build(SpringForwardJob).schedule("0 2 * * *");

		vi.advanceTimersByTime(60_000);
		await flushMicrotasks();
		expect(runCount).toBe(1);
		expect(vi.getTimerCount()).toBe(1);

		vi.advanceTimersByTime(60_000);
		await flushMicrotasks();
		expect(runCount).toBe(1);
	});

	test("does not run the same repeated local time twice when daylight saving time falls back", async () => {
		mockTimeZone("America/New_York");
		vi.useFakeTimers({ now: new Date("2026-11-01T05:20:00.000Z") });

		let runCount = 0;

		class FallBackJob extends Job {
			async run() {
				runCount += 1;
			}
		}

		scheduler.build(FallBackJob).schedule("30 1 * * *");

		vi.advanceTimersByTime(10 * 60_000);
		await flushMicrotasks();
		expect(runCount).toBe(1);

		vi.advanceTimersByTime(70 * 60_000);
		await flushMicrotasks();
		expect(runCount).toBe(1);
		expect(vi.getTimerCount()).toBe(1);
	});
});
