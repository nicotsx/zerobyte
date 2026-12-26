import { CronExpressionParser } from "cron-parser";
import { logger } from "@zerobyte/core/node";
import { PendingWork } from "./pending-work";

export type JobContext = {
	signal: AbortSignal;
	track: (work: Promise<void>) => void;
};

export interface Job {
	readonly cron: string;
	run(context: JobContext): Promise<unknown>;
}

class ScheduledTask {
	private timer: ReturnType<typeof setTimeout> | null = null;
	private active = true;
	private running = false;
	private readonly timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;

	constructor(
		private readonly jobName: string,
		private readonly cronExpression: string,
		private readonly run: () => Promise<void>,
	) {
		CronExpressionParser.parse(this.cronExpression);
		this.scheduleNext();
	}

	private getDelay(fromDate: Date) {
		const interval = CronExpressionParser.parse(this.cronExpression, {
			currentDate: fromDate,
			tz: this.timeZone,
		});
		const nextRun = interval.next().toDate();
		return Math.max(0, nextRun.getTime() - Date.now());
	}

	private clearTimer() {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
	}

	private stopScheduling(error: unknown) {
		this.active = false;
		this.clearTimer();
		logger.error(`Stopping scheduled job ${this.jobName} after cron parsing failed:`, error);
	}

	private scheduleNext(fromDate = new Date()) {
		if (!this.active) return;

		const delay = this.getDelay(fromDate);
		this.timer = setTimeout(() => {
			void this.tick();
		}, delay);
	}

	private async tick() {
		if (!this.active) return;
		this.timer = null;

		try {
			this.scheduleNext(new Date());
		} catch (error) {
			this.stopScheduling(error);
			return;
		}

		if (this.running) {
			logger.warn(`Skipping overlapping run for job ${this.jobName}`);
			return;
		}

		this.running = true;
		try {
			await this.run();
		} finally {
			this.running = false;
		}
	}

	stop() {
		this.active = false;
		this.clearTimer();
	}
}

export class Scheduler {
	private started = false;
	private readonly tasks: ScheduledTask[] = [];
	private readonly shutdown = new AbortController();
	private readonly work = new PendingWork();
	private readonly context: JobContext = { signal: this.shutdown.signal, track: this.work.track };

	start(jobs: readonly Job[]) {
		this.shutdown.signal.throwIfAborted();
		if (this.started) throw new Error("Scheduler already started");
		this.started = true;

		for (const job of jobs) {
			const name = job.constructor.name;
			const task = new ScheduledTask(name, job.cron, () => this.work.track(this.run(job)));
			this.tasks.push(task);
			logger.info(`Scheduled job ${name} with cron: ${job.cron}`);
		}
		logger.info("Scheduler started");
	}

	private async run(job: Job) {
		try {
			await job.run(this.context);
		} catch (error) {
			if (error !== this.shutdown.signal.reason) logger.error(`Job ${job.constructor.name} failed:`, error);
		}
	}

	stop() {
		for (const task of this.tasks) task.stop();
		this.shutdown.abort();
		logger.info("Scheduler stopped");
	}

	drain() {
		return this.work.drain();
	}
}
