import { afterEach, expect, test, vi } from "vitest";
import { backupsService } from "../backups.service";
import { createTestBackupSchedule } from "~/test/helpers/backup";
import { notificationsService } from "~/server/modules/notifications/notifications.service";
import { getScheduleByIdOrShortId } from "../helpers/backup-schedule-lookups";
import { getBackupTaskForSchedule, setupBackupExecution, waitForBackupTaskStatus } from "./backup-execution-setup";
import { useLocalVolumeHost } from "~/test/helpers/volume-host";

useLocalVolumeHost();

afterEach(() => {
	vi.restoreAllMocks();
});

test.each([
	{ edit: "cron", status: "succeeded", failureRetryCount: 1 },
	{ edit: "cron", status: "failed", failureRetryCount: 0 },
	{ edit: "resume", status: "failed", failureRetryCount: 0 },
	{ edit: "resume", status: "failed", failureRetryCount: 1 },
] as const)(
	"keeps the new schedule after $edit when the old run $status with $failureRetryCount retries",
	async ({ edit, status, failureRetryCount }) => {
		const { runBackupMock } = setupBackupExecution();
		const notify = vi.spyOn(notificationsService, "sendBackupNotification").mockResolvedValue();
		const schedule = await createTestBackupSchedule({
			cronExpression: "0 0 1 * *",
			maxRetries: 1,
			retryDelay: 1,
			failureRetryCount,
		});
		let editedNextRun: number | null = null;
		runBackupMock.mockImplementationOnce(async () => {
			if (edit === "resume") {
				await backupsService.setScheduleEnabled(schedule.id, false);
				await backupsService.setScheduleEnabled(schedule.id, true);
			} else {
				await backupsService.updateSchedule(schedule.id, {
					repositoryId: schedule.repositoryId,
					cronExpression: "15 * * * *",
					maxRetries: schedule.maxRetries,
					retryDelay: schedule.retryDelay,
				});
			}
			editedNextRun = (await getScheduleByIdOrShortId(schedule.id)).nextBackupAt;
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

test("empty agent warning text keeps task, schedule and notification outcomes consistent", async () => {
	const { runBackupMock } = setupBackupExecution();
	const notify = vi.spyOn(notificationsService, "sendBackupNotification").mockResolvedValue();
	const schedule = await createTestBackupSchedule();
	runBackupMock.mockResolvedValueOnce({ status: "completed", exitCode: 0, warningDetails: "", result: null });
	await backupsService.executeBackup(schedule.id);
	await waitForBackupTaskStatus(schedule.id, "succeeded");
	expect((await getBackupTaskForSchedule(schedule.id))?.outcome).toBe("success");
	expect((await getScheduleByIdOrShortId(schedule.id)).lastBackupStatus).toBe("success");
	expect(notify).toHaveBeenCalledWith(schedule.id, "success", expect.anything());
});
