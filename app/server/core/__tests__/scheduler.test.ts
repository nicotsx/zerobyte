import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { logger } from "@zerobyte/core/node";
import { type Job, type JobContext, Scheduler } from "../scheduler";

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
		scheduler.stop();
		await scheduler.drain();
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	test("stop cancels immediately and drain joins running ticks and late dispatches", async () => {
		vi.useFakeTimers({ now: new Date("2026-03-08T00:00:00.000Z") });
		const tick = Promise.withResolvers<void>();
		const task = Promise.withResolvers<void>();
		const onAbort = vi.fn();
		const started = vi.fn();

		class SlowJob implements Job {
			readonly cron = "* * * * *";

			async run({ signal, track }: JobContext) {
				signal.addEventListener("abort", onAbort);
				await tick.promise;
				track(task.promise);
			}
		}

		class DispatchJob implements Job {
			readonly cron = "* * * * *";

			async run() {
				started();
			}
		}

		scheduler.start([new SlowJob(), new DispatchJob()]);
		await vi.advanceTimersByTimeAsync(120_000);
		const stopped = vi.fn();
		scheduler.stop();
		const stopping = scheduler.drain().then(stopped);
		try {
			expect(onAbort).toHaveBeenCalledOnce();
			expect(vi.getTimerCount()).toBe(0);
			await vi.advanceTimersByTimeAsync(60_000);
			expect(started).toHaveBeenCalledTimes(2);
			expect(stopped).not.toHaveBeenCalled();
			tick.resolve();
			await vi.advanceTimersByTimeAsync(0);
			expect(stopped).not.toHaveBeenCalled();
		} finally {
			tick.resolve();
			task.resolve();
			await stopping;
		}
		expect(stopped).toHaveBeenCalledOnce();
	});

	test("stopping before registration prevents the first timer from being armed", () => {
		vi.useFakeTimers();
		scheduler.stop();

		expect(() => scheduler.start([{ cron: "* * * * *", run: async () => undefined }])).toThrow();
		expect(vi.getTimerCount()).toBe(0);
	});

	test("starting the same scheduler twice cannot duplicate timers", () => {
		vi.useFakeTimers();
		const job = { cron: "* * * * *", run: async () => undefined };
		scheduler.start([job]);

		expect(() => scheduler.start([job])).toThrow("Scheduler already started");
		expect(vi.getTimerCount()).toBe(1);
	});

	test("starting with no jobs still prevents a second start", () => {
		vi.useFakeTimers();
		scheduler.start([]);

		expect(() => scheduler.start([{ cron: "* * * * *", run: async () => undefined }])).toThrow(
			"Scheduler already started",
		);
		expect(vi.getTimerCount()).toBe(0);
	});

	test("keeps future cron ticks armed while a job is still running", async () => {
		vi.useFakeTimers({ now: new Date("2026-03-08T00:00:00.000Z") });

		let runCount = 0;
		const running = Promise.withResolvers<void>();
		const warn = vi.spyOn(logger, "warn");

		class TestJob implements Job {
			readonly cron = "* * * * *";

			async run() {
				runCount += 1;
				await running.promise;
			}
		}

		scheduler.start([new TestJob()]);

		expect(vi.getTimerCount()).toBe(1);

		try {
			await vi.advanceTimersByTimeAsync(60_000);
			expect(runCount).toBe(1);
			expect(vi.getTimerCount()).toBe(1);

			await vi.advanceTimersByTimeAsync(60_000);
			expect(runCount).toBe(1);
			expect(warn).toHaveBeenCalledWith("Skipping overlapping run for job TestJob");
			expect(vi.getTimerCount()).toBe(1);
		} finally {
			running.resolve();
		}
	});

	test("throws for invalid cron expressions instead of retrying with a fallback timer", () => {
		vi.useFakeTimers({ now: new Date("2026-03-08T00:00:00.000Z") });

		class InvalidCronJob implements Job {
			readonly cron = "not a cron";

			async run() {
				return;
			}
		}

		expect(() => scheduler.start([new InvalidCronJob()])).toThrow();
		expect(vi.getTimerCount()).toBe(0);
	});

	test("uses the local timezone instead of UTC when arming the next run", async () => {
		mockTimeZone("America/New_York");
		vi.useFakeTimers({ now: new Date("2026-01-15T04:59:00.000Z") });

		let runCount = 0;

		class MidnightJob implements Job {
			readonly cron = "0 0 * * *";

			async run() {
				runCount += 1;
			}
		}

		scheduler.start([new MidnightJob()]);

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

		class SpringForwardJob implements Job {
			readonly cron = "0 2 * * *";

			async run() {
				runCount += 1;
			}
		}

		scheduler.start([new SpringForwardJob()]);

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

		class FallBackJob implements Job {
			readonly cron = "30 1 * * *";

			async run() {
				runCount += 1;
			}
		}

		scheduler.start([new FallBackJob()]);

		vi.advanceTimersByTime(10 * 60_000);
		await flushMicrotasks();
		expect(runCount).toBe(1);

		vi.advanceTimersByTime(70 * 60_000);
		await flushMicrotasks();
		expect(runCount).toBe(1);
		expect(vi.getTimerCount()).toBe(1);
	});
});
