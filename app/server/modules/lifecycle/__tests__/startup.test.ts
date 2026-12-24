import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { db } from "~/server/db/db";
import { volumesTable } from "~/server/db/schema";
import { backupsService } from "~/server/modules/backups/backups.service";
import { repositoriesService } from "~/server/modules/repositories/repositories.service";
import { notificationsService } from "~/server/modules/notifications/notifications.service";
import { volumeService } from "~/server/modules/volumes/volume.service";
import * as provisioningModule from "~/server/modules/provisioning/provisioning";
import { RESTART_TASK_ERROR, taskStore } from "~/server/modules/tasks/tasks.store";
import { repoMutex } from "~/server/core/repository-mutex";
import { requestTaskCancel } from "~/server/modules/tasks/tasks.lifecycle";
import { getBackupTaskForSchedule, setupBackupExecution } from "../../backups/__tests__/backup-execution-setup";
import { withContext } from "~/server/core/request-context";
import { createTestBackupSchedule } from "~/test/helpers/backup";
import { createTestRepository } from "~/test/helpers/repository";
import { createTestVolume } from "~/test/helpers/volume";
import { TEST_ORG_ID } from "~/test/helpers/organization";
import { backupSchedulesTable } from "~/server/db/schema";
import { eq } from "drizzle-orm";
import { fromPartial } from "@total-typescript/shoehorn";
import type { BackendConfig } from "@zerobyte/contracts/volumes";
import { cryptoUtils } from "~/server/utils/crypto";
import { notificationDestinationsTable } from "~/server/db/schema";
import { ensureTestOrganization } from "~/test/helpers/organization";
import { encryptNotificationConfig } from "~/server/modules/notifications/notification-config-secrets";
import { logger } from "@zerobyte/core/node";

const loadStartupModule = async () => {
	const moduleUrl = new URL("../startup.ts", import.meta.url);
	moduleUrl.searchParams.set("test", crypto.randomUUID());
	return import(moduleUrl.href);
};

beforeEach(async () => {
	await db.delete(volumesTable);
	vi.spyOn(provisioningModule, "prepareProvisionedVolumes").mockResolvedValue(undefined);
	vi.spyOn(backupsService, "cleanupOrphanedSchedules").mockResolvedValue({ deletedSchedules: 0 });
	vi.spyOn(volumeService, "updateVolume").mockResolvedValue(undefined as never);
	vi.spyOn(volumeService, "mountVolume").mockResolvedValue({ status: "mounted", error: undefined });
	vi.spyOn(repositoriesService, "updateRepository").mockResolvedValue(undefined as never);
	vi.spyOn(notificationsService, "updateDestination").mockResolvedValue(undefined as never);
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

test("mounts provisioned volumes before starting repository initialization", async () => {
	const provisionRepositories = vi.fn(async () => {});
	vi.mocked(provisioningModule.prepareProvisionedVolumes).mockImplementationOnce(async () => {
		await createTestVolume({ status: "mounted" });
		return provisionRepositories;
	});
	const { prepareStartup, finishStartup } = await loadStartupModule();

	const pending = await prepareStartup();
	expect(volumeService.mountVolume).toHaveBeenCalledOnce();
	expect(provisionRepositories).not.toHaveBeenCalled();

	await finishStartup(pending);
	expect(provisionRepositories).toHaveBeenCalledOnce();
});

test("normalizes encrypted notifications at startup and continues after an unreadable credential", async () => {
	const actual = await vi.importActual<typeof import("~/server/utils/crypto")>("~/server/utils/crypto");
	vi.spyOn(cryptoUtils, "sealSecret").mockImplementation(actual.cryptoUtils.sealSecret);
	vi.spyOn(cryptoUtils, "resolveSecret").mockImplementation(actual.cryptoUtils.resolveSecret);
	vi.mocked(notificationsService.updateDestination).mockRestore();
	await ensureTestOrganization();
	const config = { type: "telegram" as const, botToken: "stored-token", chatId: "123" };
	const encrypted = await encryptNotificationConfig(config);
	const [broken, valid] = await db
		.insert(notificationDestinationsTable)
		.values([
			{
				name: "Broken startup credential",
				type: "telegram",
				organizationId: TEST_ORG_ID,
				config: { ...config, botToken: "encv1:corrupted" },
				updatedAt: 1,
			},
			{
				name: "Valid startup credential",
				type: "telegram",
				organizationId: TEST_ORG_ID,
				config: encrypted,
				updatedAt: 1,
			},
		])
		.returning();
	const error = vi.spyOn(logger, "error");
	const { prepareStartup, finishStartup } = await loadStartupModule();

	await expect(finishStartup(await prepareStartup())).resolves.toBeUndefined();

	const updated = await db.query.notificationDestinationsTable.findFirst({ where: { id: valid!.id } });
	expect(updated?.config).toEqual(encrypted);
	expect(updated?.updatedAt).toBeGreaterThan(1);
	expect(error).toHaveBeenCalledWith(
		expect.stringContaining(`Failed to update notification destination ${broken!.id}:`),
	);
});

test("passes decrypted managed-volume credentials to startup normalization", async () => {
	const actual = await vi.importActual<typeof import("~/server/utils/crypto")>("~/server/utils/crypto");
	vi.spyOn(cryptoUtils, "resolveSecret").mockImplementation(actual.cryptoUtils.resolveSecret);
	const config = {
		backend: "smb" as const,
		server: "nas",
		share: "backups",
		port: 445,
		vers: "auto" as const,
		mapToContainerUidGid: false,
		password: "stored-password",
	};
	const volume = await createTestVolume({
		type: "smb",
		status: "unmounted",
		autoRemount: false,
		config: { ...config, password: await actual.cryptoUtils.sealSecret(config.password) },
	});
	const { prepareStartup: startup } = await loadStartupModule();

	await startup();

	expect(volumeService.updateVolume).toHaveBeenCalledWith(volume.shortId, { config });
});

test("applies current config defaults to stored managed volumes during startup", async () => {
	vi.mocked(volumeService.updateVolume).mockRestore();
	const volume = await createTestVolume({
		type: "smb",
		status: "unmounted",
		autoRemount: false,
		config: fromPartial<BackendConfig>({ backend: "smb", server: "nas.example", share: "archive" }),
	});
	const { prepareStartup: startup } = await loadStartupModule();

	await startup();

	const updated = await db.query.volumesTable.findFirst({ where: { id: volume.id } });
	expect(updated?.config).toEqual({
		backend: "smb",
		server: "nas.example",
		share: "archive",
		port: 445,
		vers: "auto",
		mapToContainerUidGid: false,
	});
});

test.each(["queued", "running"] as const)(
	"shutdown leaves a %s scheduled backup eligible for restart recovery",
	async (phase) => {
		const { runBackupMock, resticBackupMock } = setupBackupExecution();
		const repository = await createTestRepository();
		const schedule = await createTestBackupSchedule({ repositoryId: repository.id, nextBackupAt: Date.now() - 1 });
		const shutdown = new AbortController();
		const release = phase === "queued" ? await repoMutex.acquireExclusive(repository.id, "check") : undefined;
		resticBackupMock.mockImplementation(
			({ signal }) =>
				new Promise((resolve) => {
					signal?.addEventListener("abort", () => resolve({ exitCode: 1, summary: "", error: "" }), {
						once: true,
					});
				}),
		);
		const running = backupsService.runScheduledBackup(schedule.id, shutdown.signal);
		try {
			await vi.waitFor(async () => {
				expect((await getBackupTaskForSchedule(schedule.id))?.status).toBe(phase);
				expect(runBackupMock).toHaveBeenCalledTimes(phase === "running" ? 1 : 0);
			});
			shutdown.abort();
			await running;
		} finally {
			shutdown.abort();
			release?.();
		}
		expect((await getBackupTaskForSchedule(schedule.id))?.cancellationRequested).toBe(false);

		const { prepareStartup } = await loadStartupModule();
		await prepareStartup();
		expect(await getBackupTaskForSchedule(schedule.id)).toMatchObject({
			status: "stale",
			error: RESTART_TASK_ERROR,
			cancellationRequested: false,
		});
		const saved = await db.query.backupSchedulesTable.findFirst({ where: { id: schedule.id } });
		expect(saved).toMatchObject({
			lastBackupStatus: "warning",
			lastBackupError: "Zerobyte was restarted during the last scheduled backup",
			nextBackupAt: null,
		});
		expect(await backupsService.getSchedulesToExecute()).toContain(schedule.id);
	},
);

test.each(["before shutdown", "during shutdown", "after drain"] as const)(
	"a user cancellation %s stays cancelled after restart",
	async (order) => {
		const { runBackupMock } = setupBackupExecution();
		const schedule = await createTestBackupSchedule({ nextBackupAt: Date.now() - 1 });
		const shutdown = new AbortController();
		const started = Promise.withResolvers<void>();
		const result = Promise.withResolvers<{ status: "cancelled" }>();
		runBackupMock.mockImplementation(async () => {
			started.resolve();
			return result.promise;
		});
		const running = backupsService.runScheduledBackup(schedule.id, shutdown.signal);
		await started.promise;
		const task = await getBackupTaskForSchedule(schedule.id);
		if (order === "before shutdown") expect(requestTaskCancel(task!.id)).toBe(true);
		shutdown.abort();
		if (order === "during shutdown") expect(requestTaskCancel(task!.id)).toBe(true);
		result.resolve({ status: "cancelled" });
		await running;
		if (order === "after drain") expect(requestTaskCancel(task!.id)).toBe(true);

		const { prepareStartup } = await loadStartupModule();
		await prepareStartup();
		expect(await getBackupTaskForSchedule(schedule.id)).toMatchObject({
			status: "cancelled",
			cancellationRequested: true,
			error: "Task was cancelled by the user",
		});
		expect(await backupsService.getSchedulesToExecute()).not.toContain(schedule.id);
	},
);

test("a refused recovery attempt remains due until the agent admits it", async () => {
	const { runBackupMock } = setupBackupExecution();
	const schedule = await createTestBackupSchedule({
		nextBackupAt: null,
		lastBackupStatus: "warning",
		maxRetries: 0,
	});
	runBackupMock.mockResolvedValueOnce({ status: "busy", error: "Previous run still finishing" });
	const signal = new AbortController().signal;
	await backupsService.runScheduledBackup(schedule.id, signal);
	expect(await backupsService.getSchedulesToExecute()).toContain(schedule.id);
	const deferred = await db.query.backupSchedulesTable.findFirst({ where: { id: schedule.id } });
	expect(deferred).toMatchObject({
		lastBackupStatus: "warning",
		lastBackupError: "Previous run still finishing",
		lastBackupAt: schedule.lastBackupAt,
		failureRetryCount: 0,
	});

	await backupsService.runScheduledBackup(schedule.id, signal);
	expect(runBackupMock).toHaveBeenCalledTimes(2);
	expect(await backupsService.getSchedulesToExecute()).not.toContain(schedule.id);
	const saved = await db.query.backupSchedulesTable.findFirst({ where: { id: schedule.id } });
	expect(saved?.lastBackupStatus).toBe("success");
});

const createInterruptedBackup = async (nextBackupAt: number) => {
	const schedule = await createTestBackupSchedule({ lastBackupStatus: "in_progress", nextBackupAt });
	const task = taskStore.create({
		organizationId: schedule.organizationId,
		resourceType: "backup_schedule",
		resourceId: schedule.shortId,
		targetDisplayName: schedule.name,
		targetAgentId: "local",
		input: { kind: "backup", scheduleId: schedule.id, scheduleShortId: schedule.shortId, manual: false },
	});
	taskStore.markRunning(task.id);
	return { schedule, task };
};

test("failed reconciliation rolls back task and schedule changes before retrying startup", async () => {
	const { schedule, task } = await createInterruptedBackup(Date.now() + 60_000);
	const { prepareStartup } = await loadStartupModule();
	const recover = backupsService.recoverInterruptedBackups;
	vi.spyOn(backupsService, "recoverInterruptedBackups").mockImplementationOnce((...args) => {
		recover(...args);
		throw new Error("recovery failed");
	});
	const publish = vi.spyOn(taskStore, "publishHistoryChanged");
	await expect(prepareStartup()).rejects.toThrow("recovery failed");
	expect(publish).not.toHaveBeenCalled();
	expect(taskStore.findById({ organizationId: schedule.organizationId, taskId: task.id })?.status).toBe("running");
	const saved = await db.query.backupSchedulesTable.findFirst({ where: { id: schedule.id } });
	expect(saved).toMatchObject({ lastBackupStatus: "in_progress", nextBackupAt: schedule.nextBackupAt });

	await prepareStartup();
	expect(taskStore.findById({ organizationId: schedule.organizationId, taskId: task.id })?.status).toBe("stale");
	expect(await db.query.backupSchedulesTable.findFirst({ where: { id: schedule.id } })).toMatchObject({
		lastBackupStatus: "warning",
		nextBackupAt: null,
	});
});

test.each(["overdue", "future"])("orphan cancellation respects the %s cron slot", async (slot) => {
	const now = Date.now();
	const nextBackupAt = now + (slot === "future" ? 60_000 : -60_000);
	const { schedule, task } = await createInterruptedBackup(nextBackupAt);
	expect(requestTaskCancel(task.id)).toBe(true);
	const saved = await db.query.backupSchedulesTable.findFirst({ where: { id: schedule.id } });
	expect(saved?.lastBackupStatus).toBe("warning");
	expect(saved?.nextBackupAt).toBeGreaterThan(now);
	if (slot === "future") expect(saved?.nextBackupAt).toBe(nextBackupAt);
});

test("marks active scheduled backup tasks stale and makes them executable again", async () => {
	const notificationSpy = vi.spyOn(notificationsService, "sendBackupNotification").mockResolvedValue();
	const volume = await createTestVolume();
	const repository = await createTestRepository();
	const nextBackupAt = Date.now() + 24 * 60 * 60 * 1000;
	const schedule = await createTestBackupSchedule({
		volumeId: volume.id,
		repositoryId: repository.id,
		lastBackupStatus: "in_progress",
		nextBackupAt,
	});
	const task = taskStore.create({
		id: "task-startup-active",
		organizationId: TEST_ORG_ID,
		resourceType: "backup_schedule",
		resourceId: schedule.shortId,
		targetDisplayName: schedule.name,
		targetAgentId: "local",
		input: {
			kind: "backup",
			scheduleId: schedule.id,
			scheduleShortId: schedule.shortId,
			manual: false,
		},
	});
	taskStore.markRunning(task.id);

	const { prepareStartup: startup } = await loadStartupModule();

	await startup();

	const updatedTask = await db.query.tasksTable.findFirst({ where: { id: task.id } });
	const updatedSchedule = await db.query.backupSchedulesTable.findFirst({ where: { id: schedule.id } });
	expect(updatedTask?.status).toBe("stale");
	expect(updatedTask?.error).toBe(RESTART_TASK_ERROR);
	expect(updatedTask?.finishedAt).toEqual(expect.any(Number));
	expect(updatedSchedule?.lastBackupStatus).toBe("warning");
	expect(updatedSchedule?.lastBackupError).toBe("Zerobyte was restarted during the last scheduled backup");
	expect(updatedSchedule?.nextBackupAt).toBeNull();
	await withContext({ organizationId: TEST_ORG_ID }, async () => {
		expect(await backupsService.getSchedulesToExecute()).toContain(schedule.id);
	});
	expect(notificationSpy).not.toHaveBeenCalled();
});

test("marks active manual backup tasks stale without making the schedule executable", async () => {
	const volume = await createTestVolume();
	const repository = await createTestRepository();
	const nextBackupAt = Date.now() + 24 * 60 * 60 * 1000;
	const schedule = await createTestBackupSchedule({
		volumeId: volume.id,
		repositoryId: repository.id,
		lastBackupStatus: "in_progress",
		nextBackupAt,
	});
	const task = taskStore.create({
		id: "task-startup-manual",
		organizationId: TEST_ORG_ID,
		resourceType: "backup_schedule",
		resourceId: schedule.shortId,
		targetDisplayName: schedule.name,
		targetAgentId: "local",
		input: {
			kind: "backup",
			scheduleId: schedule.id,
			scheduleShortId: schedule.shortId,
			manual: true,
		},
	});
	taskStore.markRunning(task.id);

	const { prepareStartup: startup } = await loadStartupModule();

	await startup();

	const updatedSchedule = await db.query.backupSchedulesTable.findFirst({ where: { id: schedule.id } });
	expect(updatedSchedule?.lastBackupStatus).toBe("warning");
	expect(updatedSchedule?.lastBackupError).toBe("Zerobyte was restarted during the last scheduled backup");
	expect(updatedSchedule?.nextBackupAt).toBe(nextBackupAt);
});

test("does not immediately retry cancellation-requested scheduled backups", async () => {
	const volume = await createTestVolume();
	const repository = await createTestRepository();
	const nextBackupAt = Date.now() + 24 * 60 * 60 * 1000;
	const schedule = await createTestBackupSchedule({
		volumeId: volume.id,
		repositoryId: repository.id,
		lastBackupStatus: "in_progress",
		nextBackupAt,
	});
	const task = taskStore.create({
		id: "task-startup-cancelling",
		organizationId: TEST_ORG_ID,
		resourceType: "backup_schedule",
		resourceId: schedule.shortId,
		targetDisplayName: schedule.name,
		targetAgentId: "local",
		input: {
			kind: "backup",
			scheduleId: schedule.id,
			scheduleShortId: schedule.shortId,
			manual: false,
		},
	});
	taskStore.markRunning(task.id);
	taskStore.requestCancel(task.id);

	const { prepareStartup: startup } = await loadStartupModule();

	await startup();

	const updatedSchedule = await db.query.backupSchedulesTable.findFirst({ where: { id: schedule.id } });
	expect(updatedSchedule?.lastBackupStatus).toBe("warning");
	expect(updatedSchedule?.lastBackupError).toBe("Zerobyte was restarted during the last scheduled backup");
	expect(updatedSchedule?.nextBackupAt).toBe(nextBackupAt);
});

test("makes in-progress scheduled backups without task rows executable again", async () => {
	const volume = await createTestVolume();
	const repository = await createTestRepository();
	const nextBackupAt = Date.now() + 24 * 60 * 60 * 1000;
	const schedule = await createTestBackupSchedule({
		volumeId: volume.id,
		repositoryId: repository.id,
		lastBackupStatus: "in_progress",
		nextBackupAt,
	});

	const { prepareStartup: startup } = await loadStartupModule();

	await startup();

	const updatedSchedule = await db.query.backupSchedulesTable.findFirst({ where: { id: schedule.id } });
	expect(updatedSchedule?.lastBackupStatus).toBe("warning");
	expect(updatedSchedule?.lastBackupError).toBe("Zerobyte was restarted during the last scheduled backup");
	expect(updatedSchedule?.nextBackupAt).toBeNull();
});

test("ignores previously stale scheduled tasks when the current interrupted task is manual", async () => {
	const volume = await createTestVolume();
	const repository = await createTestRepository();
	const nextBackupAt = Date.now() + 24 * 60 * 60 * 1000;
	const schedule = await createTestBackupSchedule({
		volumeId: volume.id,
		repositoryId: repository.id,
		lastBackupStatus: "in_progress",
		nextBackupAt,
	});
	taskStore.create({
		id: "task-a-old-scheduled",
		organizationId: TEST_ORG_ID,
		resourceType: "backup_schedule",
		resourceId: schedule.shortId,
		targetDisplayName: schedule.name,
		targetAgentId: "local",
		input: {
			kind: "backup",
			scheduleId: schedule.id,
			scheduleShortId: schedule.shortId,
			manual: false,
		},
	});
	taskStore.markActiveStale({
		organizationId: TEST_ORG_ID,
		kind: "backup",
		resourceType: "backup_schedule",
		resourceId: schedule.shortId,
		error: RESTART_TASK_ERROR,
	});
	const latestTask = taskStore.create({
		id: "task-z-new-manual",
		organizationId: TEST_ORG_ID,
		resourceType: "backup_schedule",
		resourceId: schedule.shortId,
		targetDisplayName: schedule.name,
		targetAgentId: "local",
		input: {
			kind: "backup",
			scheduleId: schedule.id,
			scheduleShortId: schedule.shortId,
			manual: true,
		},
	});
	taskStore.markRunning(latestTask.id);

	const { prepareStartup: startup } = await loadStartupModule();

	await startup();

	const updatedSchedule = await db.query.backupSchedulesTable.findFirst({ where: { id: schedule.id } });
	expect(updatedSchedule?.lastBackupStatus).toBe("warning");
	expect(updatedSchedule?.lastBackupError).toBe("Zerobyte was restarted during the last scheduled backup");
	expect(updatedSchedule?.nextBackupAt).toBe(nextBackupAt);
});

test("does not use previously stale scheduled tasks to retry immediately", async () => {
	const volume = await createTestVolume();
	const repository = await createTestRepository();
	const nextBackupAt = Date.now() + 24 * 60 * 60 * 1000;
	const schedule = await createTestBackupSchedule({
		volumeId: volume.id,
		repositoryId: repository.id,
		lastBackupStatus: "warning",
		lastBackupError: "Previous interrupted scheduled backup warning",
		nextBackupAt,
	});
	taskStore.create({
		id: "task-existing-restart-warning",
		organizationId: TEST_ORG_ID,
		resourceType: "backup_schedule",
		resourceId: schedule.shortId,
		targetDisplayName: schedule.name,
		targetAgentId: "local",
		input: {
			kind: "backup",
			scheduleId: schedule.id,
			scheduleShortId: schedule.shortId,
			manual: false,
		},
	});
	taskStore.markActiveStale({
		organizationId: TEST_ORG_ID,
		kind: "backup",
		resourceType: "backup_schedule",
		resourceId: schedule.shortId,
		error: RESTART_TASK_ERROR,
	});

	const { prepareStartup: startup } = await loadStartupModule();

	await startup();

	const updatedSchedule = await db.query.backupSchedulesTable.findFirst({ where: { id: schedule.id } });
	expect(updatedSchedule?.nextBackupAt).toBe(nextBackupAt);
});

test("does not stale tasks or schedules created after bootstrap begins", async () => {
	const bootstrapStartedAt = 1_700_000_000_000;
	vi.useFakeTimers({ now: bootstrapStartedAt - 1 });
	const volume = await createTestVolume();
	const repository = await createTestRepository();
	const oldSchedule = await createTestBackupSchedule({
		volumeId: volume.id,
		repositoryId: repository.id,
		lastBackupStatus: "in_progress",
	});
	db.update(backupSchedulesTable)
		.set({ updatedAt: bootstrapStartedAt - 1 })
		.where(eq(backupSchedulesTable.id, oldSchedule.id))
		.run();
	const oldTask = taskStore.create({
		id: "task-before-bootstrap",
		organizationId: TEST_ORG_ID,
		resourceType: "backup_schedule",
		resourceId: oldSchedule.shortId,
		targetDisplayName: oldSchedule.name,
		input: {
			kind: "backup",
			scheduleId: oldSchedule.id,
			scheduleShortId: oldSchedule.shortId,
			manual: true,
		},
	});
	taskStore.markRunning(oldTask.id);

	vi.setSystemTime(bootstrapStartedAt);
	const currentSchedule = await createTestBackupSchedule({
		volumeId: volume.id,
		repositoryId: repository.id,
		lastBackupStatus: "in_progress",
	});
	db.update(backupSchedulesTable)
		.set({ updatedAt: bootstrapStartedAt })
		.where(eq(backupSchedulesTable.id, currentSchedule.id))
		.run();
	const currentTask = taskStore.create({
		id: "task-during-bootstrap",
		organizationId: TEST_ORG_ID,
		resourceType: "backup_schedule",
		resourceId: currentSchedule.shortId,
		targetDisplayName: currentSchedule.name,
		input: {
			kind: "backup",
			scheduleId: currentSchedule.id,
			scheduleShortId: currentSchedule.shortId,
			manual: true,
		},
	});
	taskStore.markRunning(currentTask.id);

	const { prepareStartup: startup } = await loadStartupModule();
	await startup(bootstrapStartedAt);

	const staleTask = await db.query.tasksTable.findFirst({ where: { id: oldTask.id } });
	const preservedTask = await db.query.tasksTable.findFirst({ where: { id: currentTask.id } });
	const staleSchedule = await db.query.backupSchedulesTable.findFirst({ where: { id: oldSchedule.id } });
	const preservedSchedule = await db.query.backupSchedulesTable.findFirst({ where: { id: currentSchedule.id } });
	expect(staleTask?.status).toBe("stale");
	expect(staleSchedule?.lastBackupStatus).toBe("warning");
	expect(preservedTask?.status).toBe("running");
	expect(preservedSchedule?.lastBackupStatus).toBe("in_progress");
});

test("remounts saved local managed volumes without retrying other source states", async () => {
	const mountBackend = {
		type: "nfs" as const,
		config: {
			backend: "nfs" as const,
			server: "nas.example",
			exportPath: "/data",
			version: "4" as const,
			port: 2049,
			readOnly: false,
		},
	};

	const mounted = await createTestVolume({
		...mountBackend,
		name: "Startup mounted",
		autoRemount: false,
		status: "mounted",
	});
	const retryableError = await createTestVolume({
		...mountBackend,
		name: "Startup retryable error",
		autoRemount: true,
		status: "error",
	});
	const nonRetryableError = await createTestVolume({
		...mountBackend,
		name: "Startup non-retryable error",
		autoRemount: false,
		status: "error",
	});
	const unmounted = await createTestVolume({ ...mountBackend, name: "Startup unmounted", status: "unmounted" });
	const remoteManaged = await createTestVolume({
		...mountBackend,
		name: "Startup remote managed",
		agentId: "remote-agent",
		status: "mounted",
	});
	const remoteFilesystem = await createTestVolume({
		name: "Startup remote filesystem",
		agentId: "remote-agent",
		sourceKind: "filesystem",
		config: null,
		type: null,
		trustedRootId: "photos",
		relativePath: "",
		autoRemount: false,
		status: "mounted",
	});
	const localFilesystem = await createTestVolume({
		name: "Startup local filesystem",
		sourceKind: "filesystem",
		config: null,
		type: null,
		trustedRootId: "photos",
		relativePath: "",
		autoRemount: false,
		status: "mounted",
	});
	const mountVolume = vi.mocked(volumeService.mountVolume);
	mountVolume.mockRejectedValueOnce(new Error("mount failed"));

	const { prepareStartup: startup } = await loadStartupModule();

	await startup();

	expect(mountVolume).toHaveBeenCalledTimes(2);
	expect(mountVolume).toHaveBeenCalledWith(mounted.shortId);
	expect(mountVolume).toHaveBeenCalledWith(retryableError.shortId);
	expect(mountVolume).not.toHaveBeenCalledWith(nonRetryableError.shortId);
	expect(mountVolume).not.toHaveBeenCalledWith(unmounted.shortId);
	expect(mountVolume).not.toHaveBeenCalledWith(remoteManaged.shortId);
	expect(mountVolume).not.toHaveBeenCalledWith(remoteFilesystem.shortId);
	expect(mountVolume).not.toHaveBeenCalledWith(localFilesystem.shortId);
});

test.each(["mounted", "unmounted", "error"] as const)(
	"rechecks local directory volumes with status %s even without auto-remount",
	async (status) => {
		const directory = await createTestVolume({ status, autoRemount: false });
		const remoteDirectory = await createTestVolume({ status, autoRemount: false, agentId: "remote-agent" });

		const { prepareStartup: startup } = await loadStartupModule();
		await startup();

		expect(volumeService.mountVolume).toHaveBeenCalledExactlyOnceWith(directory.shortId);
		expect(volumeService.mountVolume).not.toHaveBeenCalledWith(remoteDirectory.shortId);
	},
);
