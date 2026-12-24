import { mockBuiltinRepositoryAgent } from "~/test/helpers/repository-agent";
import waitForExpect from "wait-for-expect";
import { expect, vi } from "vitest";
import { generateBackupOutput } from "~/test/helpers/restic";
import { TEST_ORG_ID } from "~/test/helpers/organization";
import * as context from "~/server/core/request-context";
import * as spawnModule from "@zerobyte/core/node";
import type { SafeSpawnParams } from "@zerobyte/core/node";
import { restic } from "~/server/core/restic";
import { repositoriesService } from "~/server/modules/repositories/repositories.service";
import { agentManager } from "~/server/modules/agents/agents-manager";
import { createAgentBackupMocks } from "~/test/helpers/agent-mock";
import { getScheduleByIdOrShortId } from "../helpers/backup-schedule-lookups";
import { volumeService } from "~/server/modules/volumes/volume.service";
import { db } from "~/server/db/db";
import { Effect } from "effect";

export const setupBackupExecution = () => {
	mockBuiltinRepositoryAgent();
	const resticBackupMock = vi.fn((_: SafeSpawnParams) =>
		Promise.resolve({ exitCode: 0, summary: generateBackupOutput(), error: "" }),
	);
	const resticForgetMock = vi.fn(() => Effect.succeed({ success: true, data: null }));
	const resticStatsMock = vi.fn(() =>
		Effect.succeed({
			total_size: 0,
			total_uncompressed_size: 0,
			compression_ratio: 0,
			compression_progress: 0,
			compression_space_saving: 0,
			snapshots_count: 0,
		}),
	);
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
	vi.spyOn(restic, "forget").mockImplementation(resticForgetMock);
	vi.spyOn(restic, "stats").mockImplementation(resticStatsMock);
	vi.spyOn(repositoriesService, "refreshRepositoryStats").mockImplementation(refreshStatsMock);
	vi.spyOn(agentManager, "runBackup").mockImplementation(runBackupMock);
	vi.spyOn(agentManager, "cancelBackup").mockImplementation(cancelBackupMock);
	vi.spyOn(agentManager, "isAgentReady").mockReturnValue(true);
	vi.spyOn(context, "getOrganizationId").mockReturnValue(TEST_ORG_ID);
	const ensureHealthyVolumeMock = vi
		.spyOn(volumeService, "ensureHealthyVolume")
		.mockImplementation(async (volume) => {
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
		resticForgetMock,
		runBackupMock,
		cancelBackupMock,
		refreshStatsMock,
		resticStatsMock,
		ensureHealthyVolumeMock,
	};
};

export const getBackupTaskForSchedule = async (scheduleId: number) => {
	const schedule = await getScheduleByIdOrShortId(scheduleId);
	return db.query.tasksTable.findFirst({
		where: {
			AND: [
				{ organizationId: TEST_ORG_ID },
				{ kind: "backup" },
				{ resourceType: "backup_schedule" },
				{ resourceId: schedule.shortId },
			],
		},
	});
};

export const waitForBackupTaskStatus = async (scheduleId: number, status: "succeeded" | "failed" | "cancelled") => {
	await waitForExpect(async () => {
		const task = await getBackupTaskForSchedule(scheduleId);
		expect(task?.status).toBe(status);
	});
};
