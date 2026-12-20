import { planBackupTiming } from "../app/server/modules/backups/backup-timing.ts";

type Job = "one" | "two";
type Status = "unused" | "running" | "success" | "cancelled" | "failed" | "interrupted";

let first: Status = "unused";
let second: Status = "unused";
let active: Job | "none" = "none";
let manual = false;
let cancellationRequested = false;
let stopped = false;
let due = true;
let retryCount = 0;
let invalidRetry = false;
let overwritten = false;
let recovered = false;
let edited = false;

export const changePolicy = () => {
	if (stopped || active === "none") return;
	edited = true;
	retryCount = 0;
};

export const start = (job: Job, onDemand: boolean) => {
	if (stopped || active !== "none" || (!onDemand && !due)) return;
	if ((job === "one" ? first : second) !== "unused") return;
	if (job === "one") first = "running";
	else second = "running";
	recovered = false;
	edited = false;
	active = job;
	due = false;
	manual = onDemand;
	cancellationRequested = false;
};

export const requestCancellation = () => {
	if (stopped || active === "none") return;
	cancellationRequested = true;
};

export const terminal = (job: Job, outcome: "success" | "cancelled" | "failed") => {
	if (stopped || job !== active) return;
	overwritten = (job === "one" ? first : second) !== "running";
	if (job === "one") first = outcome;
	else second = outcome;
	active = "none";
	const schedule = { timingRevision: 0 };
	const current = {
		timingRevision: edited ? 1 : 0,
		enabled: true,
		maxRetries: 1,
		retryDelay: 1,
		failureRetryCount: retryCount,
		nextBackupAt: 10,
	};
	const timing = planBackupTiming(
		current,
		outcome === "failed"
			? { status: "error", manual, schedule, error: "failure" }
			: outcome === "cancelled"
				? { status: "cancelled", recordTime: true, error: "cancelled" }
				: { status: "success", schedule, error: null },
		0,
		10,
	);
	const expected = outcome === "failed" && !manual && !edited && retryCount === 0;
	due = timing.nextBackupAt === 1;
	retryCount = timing.failureRetryCount;
	invalidRetry = expected !== due || (timing.retry !== null) !== due || retryCount !== (due ? 1 : 0);
};

export const shutdown = () => {
	stopped = true;
};

export const reconcile = () => {
	if (!stopped) return;
	stopped = false;
	if (active === "none") return;
	recovered = true;
	if (active === "one") first = "interrupted";
	else second = "interrupted";
	active = "none";
	due = !manual && !cancellationRequested;
	invalidRetry = due && (manual || cancellationRequested);
};

export const oneLiveRun = () =>
	(first === "running") === (active === "one") && (second === "running") === (active === "two");
export const terminalIsFinal = () => !overwritten;
export const boundedRetry = () => !invalidRetry && retryCount <= 1 && (!due || active === "none");
export const interruptedRunReleased = () =>
	!recovered || (active === "none" && due === !(manual || cancellationRequested));
