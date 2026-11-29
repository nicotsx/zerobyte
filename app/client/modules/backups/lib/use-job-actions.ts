import { type QueryClient, useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { listBackupSchedulesOptions } from "~/client/api-client/@tanstack/react-query.gen";
import { deleteBackupSchedule, runBackupNow, setBackupScheduleEnabled } from "~/client/api-client/sdk.gen";
import { parseError } from "~/client/lib/errors";
import { countJobs, type BackupJob } from "./backup-jobs";

type Failure = { job: BackupJob; message: string };
type Outcome = { succeeded: BackupJob[]; failed: Failure[] };

type EnabledOverride = { enabled: boolean; settledAt: number | null };

const MAX_LISTED_FAILURES = 3;

const describeJobs = (jobs: BackupJob[]) => (jobs.length === 1 ? jobs[0].name : countJobs(jobs.length));

const forEachJob = async (jobs: BackupJob[], run: (job: BackupJob) => Promise<unknown>): Promise<Outcome> => {
	const results = await Promise.allSettled(jobs.map(run));
	const outcome: Outcome = { succeeded: [], failed: [] };

	results.forEach((result, index) => {
		const job = jobs[index];

		if (result.status === "fulfilled") {
			outcome.succeeded.push(job);
		} else {
			outcome.failed.push({ job, message: parseError(result.reason)?.message ?? "Unknown error" });
		}
	});

	return outcome;
};

const waitForSchedulesFetch = async (queryClient: QueryClient) => {
	const options = listBackupSchedulesOptions();
	if (queryClient.isFetching({ queryKey: options.queryKey }) === 0) return;

	await queryClient.fetchQuery(options).catch(() => undefined);
};

const settleOverrides = (current: Record<string, EnabledOverride>, outcome: Outcome, enabled: boolean) => {
	const next = { ...current };
	const settledAt = Date.now();

	for (const job of outcome.succeeded) next[job.shortId] = { enabled, settledAt };
	for (const { job } of outcome.failed) delete next[job.shortId];

	return next;
};

const reportFailures = (title: string, failed: Failure[]) => {
	if (failed.length === 0) return;

	if (failed.length === 1) {
		toast.error(`${title} ${failed[0].job.name}`, { description: failed[0].message });
		return;
	}

	const listed = failed.slice(0, MAX_LISTED_FAILURES).map(({ job, message }) => `${job.name}: ${message}`);
	const remaining = failed.length - listed.length;
	if (remaining > 0) listed.push(`and ${remaining} more`);

	toast.error(`${title} ${failed.length} jobs`, { description: listed.join("\n") });
};

export const useJobActions = (schedulesUpdatedAt: number) => {
	const queryClient = useQueryClient();

	const [overrides, setOverrides] = useState<Record<string, EnabledOverride>>({});
	const togglingIds = useRef(new Set<string>());

	const toggles = useMutation({
		mutationFn: async ({ jobs, enabled }: { jobs: BackupJob[]; enabled: boolean }) => {
			const outcome = await forEachJob(jobs, (job) =>
				setBackupScheduleEnabled({ path: { shortId: job.shortId }, body: { enabled }, throwOnError: true }),
			);

			await waitForSchedulesFetch(queryClient);
			return outcome;
		},
	});

	const runs = useMutation({
		mutationFn: (jobs: BackupJob[]) =>
			forEachJob(jobs, (job) => runBackupNow({ path: { shortId: job.shortId }, throwOnError: true })),
	});

	const deletions = useMutation({
		mutationFn: (jobs: BackupJob[]) =>
			forEachJob(jobs, (job) => deleteBackupSchedule({ path: { shortId: job.shortId }, throwOnError: true })),
	});

	const resolveJob = (job: BackupJob): BackupJob => {
		const override = overrides[job.shortId];
		if (!override) return job;

		const isStillAhead = override.settledAt === null || schedulesUpdatedAt <= override.settledAt;
		return isStillAhead ? { ...job, enabled: override.enabled } : job;
	};

	const isToggling = (job: BackupJob) => overrides[job.shortId]?.settledAt === null;

	const setEnabled = async (jobs: BackupJob[], enabled: boolean) => {
		const targets = jobs.filter(
			(job) => job.enabled !== enabled && (job.cron !== "" || !enabled) && !togglingIds.current.has(job.shortId),
		);
		if (targets.length === 0) return;

		for (const job of targets) togglingIds.current.add(job.shortId);
		setOverrides((current) => ({
			...current,
			...Object.fromEntries(targets.map((job) => [job.shortId, { enabled, settledAt: null }])),
		}));

		const outcome = await toggles.mutateAsync({ jobs: targets, enabled });

		for (const job of targets) togglingIds.current.delete(job.shortId);
		setOverrides((current) => settleOverrides(current, outcome, enabled));

		if (outcome.succeeded.length > 0) {
			const changed = outcome.succeeded.map((job) => ({ ...job, enabled }));

			toast.success(`${enabled ? "Enabled" : "Paused"} ${describeJobs(changed)}`, {
				action: { label: "Undo", onClick: () => void setEnabled(changed, !enabled) },
			});
		}
		reportFailures(enabled ? "Failed to enable" : "Failed to pause", outcome.failed);
	};

	const runNow = async (jobs: BackupJob[]) => {
		const outcome = await runs.mutateAsync(jobs.filter((job) => !job.isRunning));

		if (outcome.succeeded.length > 0) toast.success(`Backup started for ${describeJobs(outcome.succeeded)}`);
		reportFailures("Failed to start backup for", outcome.failed);
	};

	const deleteJobs = async (jobs: BackupJob[]) => {
		const outcome = await deletions.mutateAsync(jobs);

		if (outcome.succeeded.length > 0) toast.success(`Deleted ${describeJobs(outcome.succeeded)}`);
		reportFailures("Failed to delete", outcome.failed);
	};

	return {
		resolveJob,
		isToggling,

		setEnabled,
		runNow,
		deleteJobs,
		isDeleting: deletions.isPending,
	};
};

export type JobActions = ReturnType<typeof useJobActions>;
