import { StatusDot, type StatusVariant } from "~/client/components/status-dot";
import { HEALTH_LABELS, getJobHealth, type BackupJob, type JobHealth } from "../lib/backup-jobs";

const HEALTH_VARIANTS: Record<JobHealth, StatusVariant> = {
	running: "info",
	error: "error",
	warning: "warning",
	active: "success",
	paused: "neutral",
};

export const JobDot = ({ job }: { job: BackupJob }) => {
	const health = getJobHealth(job);

	return (
		<span className="shrink-0">
			<StatusDot
				variant={HEALTH_VARIANTS[health]}
				label={HEALTH_LABELS[health]}
				animated={health === "running"}
			/>
		</span>
	);
};

export const FloatingBar = ({ children }: { children: React.ReactNode }) => (
	<div className="fixed bottom-6 left-1/2 z-50 -translate-x-1/2 animate-in fade-in slide-in-from-bottom-4 duration-300">
		<div className="flex items-center gap-2 rounded-full border bg-card px-3 py-2 shadow-2xl">{children}</div>
	</div>
);
