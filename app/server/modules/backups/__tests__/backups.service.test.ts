import waitForExpect from "wait-for-expect";
import { afterEach, describe, expect, test, vi } from "vitest";
import { eq } from "drizzle-orm";
import { backupsService } from "../backups.service";
import { createTestVolume } from "~/test/helpers/volume";
import { createTestBackupSchedule } from "~/test/helpers/backup";
import { createTestRepository } from "~/test/helpers/repository";
import { createTestBackupScheduleMirror } from "~/test/helpers/backup-mirror";
import { generateBackupOutput } from "~/test/helpers/restic";
import { faker } from "@faker-js/faker";
import * as spawnModule from "@zerobyte/core/node";
import type { SafeSpawnParams } from "@zerobyte/core/node";
import { db } from "~/server/db/db";
import {
	backupScheduleMirrorsTable,
	backupScheduleNotificationsTable,
	backupSchedulesTable,
	notificationDestinationsTable,
	repositoriesTable,
	volumesTable,
} from "~/server/db/schema";
import { TEST_ORG_ID } from "~/test/helpers/organization";
import * as context from "~/server/core/request-context";
import { repositoriesService } from "~/server/modules/repositories/repositories.service";
import { agentManager } from "~/server/modules/agents/agents-manager";
import { createAgentBackupMocks } from "~/test/helpers/agent-mock";
import { getScheduleByIdOrShortId } from "../helpers/backup-schedule-lookups";
import { volumeService } from "~/server/modules/volumes/volume.service";
import { useLocalVolumeHost } from "~/test/helpers/volume-host";

useLocalVolumeHost();

const setup = () => {
	const resticBackupMock = vi.fn((_: SafeSpawnParams) => Promise.resolve({ exitCode: 0, summary: "", error: "" }));
	const { runBackupMock, cancelBackupMock } = createAgentBackupMocks(resticBackupMock);
	const refreshStatsMock = vi.fn(() =>
		Promise.resolve({
			total_size: 0,
			total_uncompressed_size: 0,
			compression_ratio: 0,
			compression_progress: 0,
			compression_space_saving: 0,
			snapshots_count: 0,
		}),
	);
	vi.spyOn(spawnModule, "safeSpawn").mockImplementation(resticBackupMock);
	vi.spyOn(repositoriesService, "refreshRepositoryStats").mockImplementation(refreshStatsMock);
	vi.spyOn(agentManager, "runBackup").mockImplementation(runBackupMock);
	vi.spyOn(agentManager, "cancelBackup").mockImplementation(cancelBackupMock);
	vi.spyOn(context, "getOrganizationId").mockReturnValue(TEST_ORG_ID);
	vi.spyOn(volumeService, "ensureHealthyVolume").mockImplementation(async (volume) => {
		if (volume.status !== "mounted") {
			return {
				ready: false as const,
				reason: "Volume is not mounted",
			};
		}

		return {
			ready: true as const,
			remounted: false,
		};
	});

	return {
		resticBackupMock,
		runBackupMock,
		cancelBackupMock,
		refreshStatsMock,
	};
};

afterEach(() => {
	vi.restoreAllMocks();
});

describe("execute backup", () => {
	test("should correctly set next backup time", async () => {
		// arrange
		const { resticBackupMock } = setup();
		const volume = await createTestVolume();
		const repository = await createTestRepository();
		const schedule = await createTestBackupSchedule({
			volumeId: volume.id,
			repositoryId: repository.id,
			cronExpression: "*/5 * * * *",
		});
		expect(schedule.nextBackupAt).toBeNull();

		resticBackupMock.mockImplementationOnce(() =>
			Promise.resolve({ exitCode: 0, summary: generateBackupOutput(), error: "" }),
		);

		// act
		await backupsService.executeBackup(schedule.id);

		// assert
		await waitForExpect(async () => {
			const updatedSchedule = await getScheduleByIdOrShortId(schedule.id);
			expect(updatedSchedule.nextBackupAt).not.toBeNull();
		});
		const updatedSchedule = await getScheduleByIdOrShortId(schedule.id);
		expect(updatedSchedule.nextBackupAt).not.toBeNull();

		const nextBackupAt = new Date(updatedSchedule.nextBackupAt ?? 0);
		const now = new Date();

		expect(nextBackupAt.getTime()).toBeGreaterThanOrEqual(now.getTime());
		expect(nextBackupAt.getTime() - now.getTime()).toBeLessThanOrEqual(5 * 60 * 1000);
	});

	test("should skip backup if schedule is disabled", async () => {
		// arrange
		const { resticBackupMock } = setup();
		const volume = await createTestVolume();
		const repository = await createTestRepository();
		const schedule = await createTestBackupSchedule({
			volumeId: volume.id,
			repositoryId: repository.id,
			enabled: false,
		});

		// act
		await backupsService.executeBackup(schedule.id);

		// assert
		expect(resticBackupMock).not.toHaveBeenCalled();
	});

	test("should execute backup if schedule is disabled but the run is manual", async () => {
		// arrange
		const { resticBackupMock } = setup();
		const volume = await createTestVolume();
		const repository = await createTestRepository();
		const schedule = await createTestBackupSchedule({
			volumeId: volume.id,
			repositoryId: repository.id,
			enabled: false,
		});

		resticBackupMock.mockImplementationOnce(() =>
			Promise.resolve({ exitCode: 0, summary: generateBackupOutput(), error: "" }),
		);

		// act
		await backupsService.executeBackup(schedule.id, true);

		// assert
		await waitForExpect(async () => {
			expect(resticBackupMock).toHaveBeenCalled();
			const updatedSchedule = await getScheduleByIdOrShortId(schedule.id);
			expect(updatedSchedule.lastBackupStatus).toBe("success");
			expect(updatedSchedule.lastBackupAt).not.toBeNull();
		});
	});

	test("should keep next backup time empty for manual-only schedules after a manual run", async () => {
		// arrange
		const { resticBackupMock } = setup();
		const volume = await createTestVolume();
		const repository = await createTestRepository();
		const schedule = await createTestBackupSchedule({
			volumeId: volume.id,
			repositoryId: repository.id,
			enabled: false,
			cronExpression: "",
		});

		resticBackupMock.mockImplementationOnce(() =>
			Promise.resolve({ exitCode: 0, summary: generateBackupOutput(), error: "" }),
		);

		// act
		await backupsService.executeBackup(schedule.id, true);

		// assert
		const updatedSchedule = await getScheduleByIdOrShortId(schedule.id);
		expect(updatedSchedule.nextBackupAt).toBeNull();
	});

	test("should reject the backup if the previous one is still running", async () => {
		// arrange
		const { resticBackupMock } = setup();
		const volume = await createTestVolume();
		const repository = await createTestRepository();
		const schedule = await createTestBackupSchedule({
			volumeId: volume.id,
			repositoryId: repository.id,
		});

		resticBackupMock.mockImplementation(async () => {
			await new Promise((resolve) => setTimeout(resolve, 100));
			return Promise.resolve({ exitCode: 0, summary: generateBackupOutput(), error: "" });
		});

		// act
		void backupsService.executeBackup(schedule.id);

		await waitForExpect(() => {
			expect(resticBackupMock).toHaveBeenCalledTimes(1);
		});

		await expect(backupsService.executeBackup(schedule.id)).rejects.toThrow(
			"Backup is already running for this schedule",
		);

		// assert
		expect(resticBackupMock).toHaveBeenCalledTimes(1);
	});

	test("should set the backup status to failed if restic returns a 3 exit code", async () => {
		// arrange
		const { resticBackupMock } = setup();
		const volume = await createTestVolume();
		const repository = await createTestRepository();
		const schedule = await createTestBackupSchedule({
			volumeId: volume.id,
			repositoryId: repository.id,
		});

		resticBackupMock.mockImplementationOnce(() =>
			Promise.resolve({ exitCode: 3, summary: generateBackupOutput(), error: "Some error occurred" }),
		);

		// act
		await backupsService.executeBackup(schedule.id);

		// assert
		await waitForExpect(async () => {
			const updatedSchedule = await getScheduleByIdOrShortId(schedule.id);
			expect(updatedSchedule.lastBackupStatus).toBe("warning");
		});
	});

	test("should set the backup status to failed if restic returns a non zero exit code", async () => {
		// arrange
		const { resticBackupMock } = setup();
		const volume = await createTestVolume();
		const repository = await createTestRepository();
		const schedule = await createTestBackupSchedule({
			volumeId: volume.id,
			repositoryId: repository.id,
		});

		resticBackupMock.mockImplementationOnce(() =>
			Promise.resolve({ exitCode: 1, summary: generateBackupOutput(), error: "Some error occurred" }),
		);

		// act
		await backupsService.executeBackup(schedule.id);

		// assert
		await waitForExpect(async () => {
			const updatedSchedule = await getScheduleByIdOrShortId(schedule.id);
			expect(updatedSchedule.lastBackupStatus).toBe("error");
		});
	});
});

describe("getSchedulesToExecute", () => {
	test("should return schedules with NULL lastBackupStatus", async () => {
		// arrange
		setup();
		const volume = await createTestVolume();
		const repository = await createTestRepository();

		const schedule = await createTestBackupSchedule({
			volumeId: volume.id,
			repositoryId: repository.id,
			enabled: true,
			cronExpression: "* * * * *",
			lastBackupStatus: null,
			nextBackupAt: faker.date.past().getTime(),
		});

		// act
		const schedulesToExecute = await backupsService.getSchedulesToExecute();

		// assert
		expect(schedulesToExecute).toContain(schedule.id);
	});
});

describe("getScheduleByIdOrShortId", () => {
	test("should resolve a schedule by numeric id string", async () => {
		setup();
		const volume = await createTestVolume();
		const repository = await createTestRepository();
		const schedule = await createTestBackupSchedule({
			volumeId: volume.id,
			repositoryId: repository.id,
		});

		const found = await getScheduleByIdOrShortId(String(schedule.id));

		expect(found.id).toBe(schedule.id);
		expect(found.shortId).toBe(schedule.shortId);
	});

	test("should resolve a schedule by short id", async () => {
		setup();
		const volume = await createTestVolume();
		const repository = await createTestRepository();
		const schedule = await createTestBackupSchedule({
			volumeId: volume.id,
			repositoryId: repository.id,
		});

		const found = await getScheduleByIdOrShortId(schedule.shortId);

		expect(found.id).toBe(schedule.id);
		expect(found.shortId).toBe(schedule.shortId);
	});

	test("should not return schedules from another organization", async () => {
		setup();
		const otherOrgId = faker.string.uuid();
		const schedule = await createTestBackupSchedule({
			organizationId: otherOrgId,
		});

		await expect(getScheduleByIdOrShortId(schedule.shortId)).rejects.toThrow("Backup schedule not found");
		await expect(getScheduleByIdOrShortId(schedule.id)).rejects.toThrow("Backup schedule not found");
	});
});

describe("manual only schedules", () => {
	test("rejects an incompatible remote source before creating a schedule", async () => {
		setup();
		const volume = await createTestVolume({
			agentId: "agent-remote",
			sourceKind: "filesystem",
			config: null,
			type: null,
			trustedRootId: "root-1",
			relativePath: "source",
		});
		const repository = await createTestRepository();

		await expect(
			backupsService.createSchedule({
				name: "remote-to-local",
				volumeId: volume.shortId,
				repositoryId: repository.shortId,
				enabled: false,
				cronExpression: "",
				retryDelay: 0,
				maxRetries: 0,
			}),
		).rejects.toThrow("Local repositories are only available to sources on this server.");

		const persisted = await db.query.backupSchedulesTable.findFirst({ where: { name: "remote-to-local" } });
		expect(persisted).toBeUndefined();
	});

	test("rejects an incompatible update without changing the existing repository", async () => {
		setup();
		const volume = await createTestVolume({
			agentId: "agent-remote",
			sourceKind: "filesystem",
			config: null,
			type: null,
			trustedRootId: "root-1",
			relativePath: "source",
		});
		const compatibleRepository = await createTestRepository({
			type: "rest",
			config: { backend: "rest", url: "https://backup.example.test" },
		});
		const incompatibleRepository = await createTestRepository();
		const schedule = await createTestBackupSchedule({
			volumeId: volume.id,
			repositoryId: compatibleRepository.id,
		});

		await expect(
			backupsService.updateSchedule(schedule.id, {
				repositoryId: incompatibleRepository.shortId,
				cronExpression: schedule.cronExpression,
				retryDelay: 0,
				maxRetries: 0,
			}),
		).rejects.toThrow("Local repositories are only available to sources on this server.");

		const persisted = await db.query.backupSchedulesTable.findFirst({ where: { id: schedule.id } });
		expect(persisted?.repositoryId).toBe(compatibleRepository.id);
	});

	test("should create a manual-only schedule without a next backup time", async () => {
		setup();
		const volume = await createTestVolume();
		const repository = await createTestRepository();

		const schedule = await backupsService.createSchedule({
			name: "manual-only",
			volumeId: volume.shortId,
			repositoryId: repository.shortId,
			enabled: false,
			cronExpression: "",
			retryDelay: 0,
			maxRetries: 0,
		});

		expect(schedule.cronExpression).toBe("");
		expect(schedule.nextBackupAt).toBeNull();
		expect(schedule.enabled).toBe(false);
	});

	test("should reject enabled manual-only schedules on create", async () => {
		setup();
		const volume = await createTestVolume();
		const repository = await createTestRepository();

		await expect(
			backupsService.createSchedule({
				name: "manual-only",
				volumeId: volume.shortId,
				repositoryId: repository.shortId,
				enabled: true,
				cronExpression: "",
				retryDelay: 0,
				maxRetries: 0,
			}),
		).rejects.toThrow("Enabled schedules require a cron expression");
	});

	test("should clear the next backup time when updating a schedule to manual-only", async () => {
		setup();
		const volume = await createTestVolume();
		const repository = await createTestRepository();
		const schedule = await createTestBackupSchedule({
			volumeId: volume.id,
			repositoryId: repository.id,
			enabled: true,
			cronExpression: "0 0 * * *",
			nextBackupAt: faker.date.future().getTime(),
		});

		const updatedSchedule = await backupsService.updateSchedule(schedule.id, {
			repositoryId: repository.shortId,
			enabled: false,
			cronExpression: "",
			retryDelay: 0,
			maxRetries: 0,
		});

		expect(updatedSchedule.cronExpression).toBe("");
		expect(updatedSchedule.nextBackupAt).toBeNull();
		expect(updatedSchedule.enabled).toBe(false);
	});

	test("should reject enabled manual-only schedules on update", async () => {
		setup();
		const volume = await createTestVolume();
		const repository = await createTestRepository();
		const schedule = await createTestBackupSchedule({
			volumeId: volume.id,
			repositoryId: repository.id,
			enabled: false,
			cronExpression: "",
			nextBackupAt: null,
		});

		await expect(
			backupsService.updateSchedule(schedule.id, {
				repositoryId: repository.shortId,
				enabled: true,
				cronExpression: "",
				retryDelay: 0,
				maxRetries: 0,
			}),
		).rejects.toThrow("Enabled schedules require a cron expression");
	});
});

describe("schedule retention policy", () => {
	test("should clear retention policy when updating with an empty policy", async () => {
		setup();
		const repository = await createTestRepository();
		const schedule = await createTestBackupSchedule({
			repositoryId: repository.id,
			retentionPolicy: { keepDaily: 7 },
		});

		const updatedSchedule = await backupsService.updateSchedule(schedule.id, {
			repositoryId: repository.shortId,
			cronExpression: schedule.cronExpression,
			retentionPolicy: {},
			retryDelay: 15 * 60 * 1000,
			maxRetries: 2,
		});

		expect(updatedSchedule.retentionPolicy).toBeNull();
	});
});

describe("schedule compression mode", () => {
	test("stores the compression mode when creating a schedule", async () => {
		setup();
		const volume = await createTestVolume();
		const repository = await createTestRepository();

		const schedule = await backupsService.createSchedule({
			name: "with-compression",
			volumeId: volume.shortId,
			repositoryId: repository.shortId,
			enabled: false,
			cronExpression: "",
			compressionMode: "off",
			retryDelay: 0,
			maxRetries: 0,
		});

		expect(schedule.compressionMode).toBe("off");
	});

	test("defaults to inherit (null) when creating a schedule without a compression mode", async () => {
		setup();
		const volume = await createTestVolume();
		const repository = await createTestRepository();

		const schedule = await backupsService.createSchedule({
			name: "inherit-compression",
			volumeId: volume.shortId,
			repositoryId: repository.shortId,
			enabled: false,
			cronExpression: "",
			retryDelay: 0,
			maxRetries: 0,
		});

		expect(schedule.compressionMode).toBeNull();
	});

	test("toggles the compression override on and off via update", async () => {
		setup();
		const volume = await createTestVolume();
		const repository = await createTestRepository();
		const schedule = await createTestBackupSchedule({
			volumeId: volume.id,
			repositoryId: repository.id,
			enabled: false,
			cronExpression: "",
		});
		expect(schedule.compressionMode).toBeNull();

		const withOverride = await backupsService.updateSchedule(schedule.id, {
			repositoryId: repository.shortId,
			cronExpression: "",
			compressionMode: "max",
			retryDelay: 0,
			maxRetries: 0,
		});
		expect(withOverride.compressionMode).toBe("max");

		const cleared = await backupsService.updateSchedule(schedule.id, {
			repositoryId: repository.shortId,
			cronExpression: "",
			compressionMode: null,
			retryDelay: 0,
			maxRetries: 0,
		});
		expect(cleared.compressionMode).toBeNull();
	});
});

describe("schedule webhooks", () => {
	test("stores pre and post backup webhooks when creating a schedule", async () => {
		setup();
		const volume = await createTestVolume();
		const repository = await createTestRepository();

		const backupWebhooks = {
			pre: {
				url: "http://localhost:8080/stop",
				headers: ["authorization: Bearer stop-token"],
				body: '{"action":"stop"}',
				insecureTls: true,
			},
			post: {
				url: "http://localhost:8080/start",
				headers: ["authorization: Bearer start-token"],
				body: '{"action":"start"}',
				insecureTls: true,
			},
		};

		const schedule = await backupsService.createSchedule({
			name: "with-webhooks",
			volumeId: volume.shortId,
			repositoryId: repository.shortId,
			enabled: true,
			cronExpression: "0 0 * * *",
			backupWebhooks,
			retryDelay: 15 * 60 * 1000,
			maxRetries: 2,
		});

		expect(schedule.backupWebhooks).toEqual(backupWebhooks);
	});

	test("clears backup webhooks when updating a schedule with null values", async () => {
		setup();
		const repository = await createTestRepository();
		const schedule = await createTestBackupSchedule({
			repositoryId: repository.id,
			backupWebhooks: {
				pre: { url: "http://localhost:8080/stop" },
				post: { url: "http://localhost:8080/start" },
			},
		});

		const updated = await backupsService.updateSchedule(schedule.id, {
			repositoryId: repository.shortId,
			cronExpression: schedule.cronExpression,
			backupWebhooks: null,
			retryDelay: 15 * 60 * 1000,
			maxRetries: 2,
		});

		expect(updated.backupWebhooks).toBeNull();
	});
});

describe("listSchedules", () => {
	test("should ignore schedules with missing relations", async () => {
		setup();
		const healthyVolume = await createTestVolume();
		const healthyRepository = await createTestRepository();
		const healthySchedule = await createTestBackupSchedule({
			volumeId: healthyVolume.id,
			repositoryId: healthyRepository.id,
		});

		const orphanVolume = await createTestVolume();
		const orphanRepository = await createTestRepository();
		const orphanSchedule = await createTestBackupSchedule({
			volumeId: orphanVolume.id,
			repositoryId: orphanRepository.id,
		});

		await db.delete(volumesTable).where(eq(volumesTable.id, orphanVolume.id));

		const schedules = await backupsService.listSchedules();

		expect(schedules.map((schedule) => schedule.id)).toContain(healthySchedule.id);
		expect(schedules.map((schedule) => schedule.id)).not.toContain(orphanSchedule.id);
	});

	test("should ignore schedules with missing repository relation", async () => {
		setup();
		const healthyVolume = await createTestVolume();
		const healthyRepository = await createTestRepository();
		const healthySchedule = await createTestBackupSchedule({
			volumeId: healthyVolume.id,
			repositoryId: healthyRepository.id,
		});

		const orphanVolume = await createTestVolume();
		const orphanRepository = await createTestRepository();
		const orphanSchedule = await createTestBackupSchedule({
			volumeId: orphanVolume.id,
			repositoryId: orphanRepository.id,
		});

		await db.delete(repositoriesTable).where(eq(repositoriesTable.id, orphanRepository.id));

		const schedules = await backupsService.listSchedules();

		expect(schedules.map((schedule) => schedule.id)).toContain(healthySchedule.id);
		expect(schedules.map((schedule) => schedule.id)).not.toContain(orphanSchedule.id);
	});

	test("should include notification assignments and mirrors", async () => {
		setup();
		const volume = await createTestVolume();
		const repository = await createTestRepository();
		const mirrorRepository = await createTestRepository();
		const schedule = await createTestBackupSchedule({ volumeId: volume.id, repositoryId: repository.id });
		const otherSchedule = await createTestBackupSchedule({ volumeId: volume.id, repositoryId: repository.id });

		const [destination] = await db
			.insert(notificationDestinationsTable)
			.values({
				name: faker.string.uuid(),
				enabled: true,
				type: "discord",
				config: { type: "discord", webhookUrl: "https://example.com/webhook" },
				organizationId: TEST_ORG_ID,
			})
			.returning();

		await db.insert(backupScheduleNotificationsTable).values({
			scheduleId: schedule.id,
			destinationId: destination.id,
			notifyOnStart: false,
			notifyOnSuccess: false,
			notifyOnWarning: true,
			notifyOnFailure: true,
		});
		await createTestBackupScheduleMirror(schedule.id, mirrorRepository.id, { enabled: false });

		const schedules = await backupsService.listSchedules();
		const listed = schedules.find((item) => item.id === schedule.id);
		const otherListed = schedules.find((item) => item.id === otherSchedule.id);

		expect(listed?.notifications).toEqual([{ destinationId: destination.id, name: destination.name }]);
		expect(listed?.mirrors).toEqual([{ repositoryId: mirrorRepository.shortId, name: mirrorRepository.name }]);

		expect(otherListed).toMatchObject({ notifications: [], mirrors: [] });
	});
});

test("a queued retry stays with its original primary", async () => {
	setup();
	const primary = await createTestRepository();
	const schedule = await createTestBackupSchedule({
		cronExpression: "0 2 * * *",
		failureRetryCount: 1,
		nextBackupAt: 1234,
	});
	const data = {
		cronExpression: schedule.cronExpression,
		maxRetries: schedule.maxRetries,
		retryDelay: schedule.retryDelay,
	};
	const original = await getScheduleByIdOrShortId(schedule.id);
	expect(
		await backupsService.updateSchedule(schedule.id, { ...data, repositoryId: original.repository.shortId }),
	).toMatchObject({ nextBackupAt: 1234, failureRetryCount: 1 });
	const changed = await backupsService.updateSchedule(schedule.id, { ...data, repositoryId: primary.shortId });
	expect(changed.failureRetryCount).toBe(0);
	expect(changed.nextBackupAt).toBeGreaterThan(Date.now());
});

test("keeps a pending retry on unrelated edits and resets it when the timing changes", async () => {
	setup();
	const schedule = await createTestBackupSchedule({
		cronExpression: "0 2 * * *",
		failureRetryCount: 1,
		maxRetries: 3,
		retryDelay: 60000,
		nextBackupAt: 1234,
	});
	const data = {
		repositoryId: schedule.repositoryId,
		cronExpression: schedule.cronExpression,
		maxRetries: 3,
		retryDelay: 60000,
	};
	expect(await backupsService.updateSchedule(schedule.id, { ...data, name: "Renamed schedule" })).toMatchObject({
		failureRetryCount: 1,
		nextBackupAt: 1234,
	});
	expect(await backupsService.updateSchedule(schedule.id, { ...data, maxRetries: 0 })).toMatchObject({
		failureRetryCount: 0,
		nextBackupAt: expect.any(Number),
	});
});

describe("setScheduleEnabled", () => {
	test("pauses and enables a schedule without changing its other settings", async () => {
		setup();
		const schedule = await createTestBackupSchedule({
			cronExpression: "0 2 * * *",
			enabled: true,
			maxRetries: 4,
			retryDelay: 75_000,
			nextBackupAt: 1_000,
		});

		await backupsService.setScheduleEnabled(schedule.shortId, false);
		const paused = await db.query.backupSchedulesTable.findFirst({ where: { id: schedule.id } });

		expect(paused).toMatchObject({
			enabled: false,
			cronExpression: "0 2 * * *",
			repositoryId: schedule.repositoryId,
			maxRetries: 4,
			retryDelay: 75_000,
		});

		await backupsService.setScheduleEnabled(schedule.shortId, true);
		const enabled = await db.query.backupSchedulesTable.findFirst({ where: { id: schedule.id } });

		expect(enabled).toMatchObject({ enabled: true, maxRetries: 4, retryDelay: 75_000 });
		expect(enabled?.nextBackupAt).toBeGreaterThan(Date.now());
	});

	test("refuses to enable a manual-only schedule", async () => {
		setup();
		const schedule = await createTestBackupSchedule({ cronExpression: "", enabled: false });

		await expect(backupsService.setScheduleEnabled(schedule.shortId, true)).rejects.toThrow(
			"Enabled schedules require a cron expression",
		);

		const persisted = await db.query.backupSchedulesTable.findFirst({ where: { id: schedule.id } });
		expect(persisted?.enabled).toBe(false);
	});

	test("rejects clearing the cron when a concurrent request enabled the schedule", async () => {
		setup();
		const schedule = await createTestBackupSchedule({ cronExpression: "0 2 * * *", enabled: false });
		const [edit, enable] = await Promise.allSettled([
			backupsService.updateSchedule(schedule.id, {
				repositoryId: schedule.repositoryId,
				cronExpression: "",
				maxRetries: 0,
				retryDelay: 60000,
			}),
			backupsService.setScheduleEnabled(schedule.id, true),
		]);
		expect(enable.status).toBe("fulfilled");
		expect(edit).toMatchObject({ status: "rejected", reason: { statusCode: 409 } });

		expect(await getScheduleByIdOrShortId(schedule.id)).toMatchObject({
			enabled: true,
			cronExpression: schedule.cronExpression,
			nextBackupAt: expect.any(Number),
		});
	});

	test("refuses to enable a schedule whose cron was cleared after it was read", async () => {
		setup();
		const schedule = await createTestBackupSchedule({ cronExpression: "0 2 * * *", enabled: false });
		const findFirst = db.query.backupSchedulesTable.findFirst.bind(db.query.backupSchedulesTable);

		vi.spyOn(db.query.backupSchedulesTable, "findFirst").mockImplementationOnce(((
			...args: Parameters<typeof findFirst>
		) =>
			Promise.resolve(findFirst(...args)).then(async (read) => {
				await db
					.update(backupSchedulesTable)
					.set({ cronExpression: "" })
					.where(eq(backupSchedulesTable.id, schedule.id));
				return read;
			})) as unknown as typeof findFirst);

		await expect(backupsService.setScheduleEnabled(schedule.shortId, true)).rejects.toThrow(
			"The backup schedule changed while it was being updated",
		);

		const persisted = await db.query.backupSchedulesTable.findFirst({ where: { id: schedule.id } });
		expect(persisted).toMatchObject({ enabled: false, cronExpression: "" });
	});
});

describe("cleanupOrphanedSchedules", () => {
	test("should return zero when cascades already removed orphaned schedules", async () => {
		setup();
		const healthyVolume = await createTestVolume();
		const healthyRepository = await createTestRepository();
		const healthySchedule = await createTestBackupSchedule({
			volumeId: healthyVolume.id,
			repositoryId: healthyRepository.id,
		});

		const orphanVolume = await createTestVolume();
		const orphanRepository = await createTestRepository();
		const orphanSchedule = await createTestBackupSchedule({
			volumeId: orphanVolume.id,
			repositoryId: orphanRepository.id,
		});

		const mirrorRepository = await createTestRepository();
		await db.insert(backupScheduleMirrorsTable).values({
			scheduleId: orphanSchedule.id,
			repositoryId: mirrorRepository.id,
			enabled: true,
		});

		await db.delete(volumesTable).where(eq(volumesTable.id, orphanVolume.id));

		const cleanupResult = await backupsService.cleanupOrphanedSchedules();

		expect(cleanupResult.deletedSchedules).toBe(0);

		const deletedSchedule = await db.query.backupSchedulesTable.findFirst({
			where: { id: orphanSchedule.id },
			columns: { id: true },
		});
		expect(deletedSchedule).toBeUndefined();

		const remainingHealthySchedule = await db.query.backupSchedulesTable.findFirst({
			where: { id: healthySchedule.id },
			columns: { id: true },
		});
		expect(remainingHealthySchedule?.id).toBe(healthySchedule.id);

		const orphanMirrors = await db.query.backupScheduleMirrorsTable.findMany({
			where: { scheduleId: orphanSchedule.id },
			columns: { id: true },
		});
		expect(orphanMirrors).toHaveLength(0);
	});
});

test.each(["create", "rename"])("serializes concurrent schedule names on %s", async (operation) => {
	setup();
	const first = await createTestBackupSchedule();
	const second = await createTestBackupSchedule();
	const name = faker.string.uuid();
	const results = await Promise.allSettled(
		[first, second].map((schedule) => {
			const data = {
				name,
				repositoryId: schedule.repositoryId,
				cronExpression: schedule.cronExpression,
				maxRetries: 0,
				retryDelay: 60000,
			};
			return operation === "create"
				? backupsService.createSchedule({ ...data, enabled: true, volumeId: schedule.volumeId })
				: backupsService.updateSchedule(schedule.id, data);
		}),
	);
	expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
	expect(results.find((result) => result.status === "rejected")?.reason).toMatchObject({ statusCode: 409 });
	expect(await db.query.backupSchedulesTable.findMany({ where: { name, organizationId: TEST_ORG_ID } })).toHaveLength(
		1,
	);
});
