import { afterEach, expect, test, vi } from "vitest";
import { backupsService } from "../backups.service";
import { createTestBackupSchedule } from "~/test/helpers/backup";
import { notificationsService } from "~/server/modules/notifications/notifications.service";
import { getScheduleByIdOrShortId } from "../helpers/backup-schedule-lookups";
import { setupBackupExecution, waitForBackupTaskStatus } from "./backup-execution-setup";

afterEach(() => {
	vi.restoreAllMocks();
});

test.each(["succeeded", "failed"] as const)(
	"preserves the edited next run when the in-flight backup has %s",
	async (status) => {
		const { runBackupMock } = setupBackupExecution();
		const notify = vi.spyOn(notificationsService, "sendBackupNotification").mockResolvedValue();
		const schedule = await createTestBackupSchedule({
			cronExpression: "0 0 * * *",
			maxRetries: 2,
			retryDelay: 60000,
		});
		let editedNextRun: number | null = null;
		runBackupMock.mockImplementationOnce(async () => {
			const edited = await backupsService.updateSchedule(schedule.id, {
				repositoryId: schedule.repositoryId,
				cronExpression: "15 * * * *",
				maxRetries: 2,
				retryDelay: 60000,
			});
			editedNextRun = edited.nextBackupAt;
			if (status === "failed") return { status: "failed", error: "backup failed" };
			return { status: "completed", exitCode: 0, warningDetails: null, result: null };
		});
		await backupsService.executeBackup(schedule.id);
		await waitForBackupTaskStatus(schedule.id, status);
		expect(editedNextRun).not.toBeNull();
		expect(await getScheduleByIdOrShortId(schedule.id)).toMatchObject({
			nextBackupAt: editedNextRun,
			failureRetryCount: 0,
			lastBackupStatus: status === "failed" ? "error" : "success",
		});
		expect(notify).not.toHaveBeenCalledWith(
			schedule.id,
			"failure",
			expect.objectContaining({ error: expect.stringContaining("Retrying") }),
		);
	},
);
