import { getCompletedBackupOutcome } from "@zerobyte/core/backup-hooks/outcome";
import type { TaskOutcome, TaskResult } from "~/schemas/tasks";

export const getCompletedTaskOutcome = (result: TaskResult): TaskOutcome => {
	if (result.kind === "backup") {
		return getCompletedBackupOutcome(result.exitCode, result.warningDetails);
	}

	if (result.kind === "doctor" && (result.repositoryStatus === "error" || !result.doctorResult.success)) {
		return "error";
	}

	return "success";
};
