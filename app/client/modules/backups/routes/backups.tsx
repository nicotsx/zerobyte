import { useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CalendarClock, Plus } from "lucide-react";
import { useState } from "react";
import { listBackupSchedulesOptions } from "~/client/api-client/@tanstack/react-query.gen";
import { EmptyState } from "~/client/components/empty-state";
import { Button } from "~/client/components/ui/button";
import { cn } from "~/client/lib/utils";
import { useActiveBackupTasks } from "../backup-tasks";
import { BackupCardsGrid } from "../components/backup-cards-grid";
import { BackupJobsTable } from "../components/backup-jobs-table";
import { toBackupJob } from "../lib/backup-jobs";
import { useBackupsView } from "../lib/use-backups-view";
import { useJobActions } from "../lib/use-job-actions";

export function BackupsPage() {
	const { data: schedules, dataUpdatedAt } = useSuspenseQuery({
		...listBackupSchedulesOptions(),
	});

	const { data: activeBackupTasks } = useActiveBackupTasks();
	const activeScheduleShortIds = new Set(activeBackupTasks.map((task) => task.resourceId));

	const [view] = useBackupsView();

	const [hasOpenedTable, setHasOpenedTable] = useState(view === "table");
	if (view === "table" && !hasOpenedTable) setHasOpenedTable(true);

	const actions = useJobActions(dataUpdatedAt);

	if (schedules.length === 0) {
		return (
			<EmptyState
				icon={CalendarClock}
				title="No backup job"
				description="Backup jobs help you automate the process of backing up your volumes on a regular schedule to ensure your data is safe and secure."
				button={
					<Button asChild>
						<Link to="/backups/create">
							<Plus className="h-4 w-4 mr-2" />
							Create a backup job
						</Link>
					</Button>
				}
			/>
		);
	}

	const jobs = schedules.map((schedule) =>
		actions.resolveJob(toBackupJob(schedule, activeScheduleShortIds.has(schedule.shortId))),
	);

	return (
		<div className="container mx-auto">
			{view === "cards" && (
				<BackupCardsGrid schedules={schedules} activeScheduleShortIds={activeScheduleShortIds} />
			)}

			{hasOpenedTable && (
				<div className={cn(view !== "table" && "hidden")}>
					<BackupJobsTable jobs={jobs} actions={actions} isActive={view === "table"} />
				</div>
			)}
		</div>
	);
}
