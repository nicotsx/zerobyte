import { replaceRepositoryAccess } from "~/server/db/repository-access";
import { AgentCommandFailed } from "../../agents/agents-manager";
import { Effect } from "effect";
import { afterEach, expect, test, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "~/server/db/db";
import { volumesTable } from "~/server/db/schema";
import { withContext } from "~/server/core/request-context";
import { agentManager } from "../../agents/agents-manager";
import { createTrustedFilesystemSource } from "../../volumes/__tests__/trusted-filesystem-source.fixture";
import { createTestSession } from "~/test/helpers/auth";
import { createTestRepository } from "~/test/helpers/repository";
import { createTestBackupSchedule } from "~/test/helpers/backup";
import { executionPlanner } from "~/server/execution/planner";
import { requirePlan } from "~/server/execution/require-plan";
import { backupExecutor } from "../backup-executor";

afterEach(() => vi.restoreAllMocks());

test("keeps the captured source and machine together when a queued source is edited", async () => {
	const { organizationId } = await createTestSession();
	const original = await createTrustedFilesystemSource(organizationId);
	const replacement = await createTrustedFilesystemSource(organizationId);
	const repository = await createTestRepository({
		organizationId,
		type: "s3",
		allowedAgentIds: [original.agentId],
		config: {
			backend: "s3",
			endpoint: "https://s3.example.com",
			bucket: "backups",
			accessKeyId: "test-key",
			secretAccessKey: "test-secret",
		},
	});
	const schedule = await createTestBackupSchedule({
		organizationId,
		volumeId: original.volume.id,
		repositoryId: repository.id,
	});

	const target = requirePlan(executionPlanner.backup(organizationId, original.volume, repository));

	await db
		.update(volumesTable)
		.set({ agentId: replacement.agentId, relativePath: "new/location" })
		.where(eq(volumesTable.id, original.volume.id));

	const readiness = vi.spyOn(agentManager, "isAgentReady").mockReturnValue(false);
	const preflight = vi
		.spyOn(agentManager, "runFilesystemCommand")
		.mockReturnValue(Effect.fail(new AgentCommandFailed({ message: "Unexpected backup preflight" })));
	const dispatch = vi
		.spyOn(agentManager, "runBackup")
		.mockResolvedValue({ status: "completed", exitCode: 0, result: null, warningDetails: null });

	await withContext({ organizationId }, () =>
		backupExecutor.execute({
			jobId: "queued-source-change",
			target,
			schedule,
			volume: original.volume,
			repository,
			signal: new AbortController().signal,
			onProgress: () => {},
		}),
	);

	expect(dispatch.mock.calls[0]?.[1].payload.source).toEqual({ rootId: "photos", relativePath: "family" });
	expect(dispatch.mock.calls[0]?.[0]).toBe(original.agentId);
	expect(preflight).not.toHaveBeenCalled();
	expect(readiness).not.toHaveBeenCalled();
	expect(await db.query.volumesTable.findFirst({ where: { id: original.volume.id } })).toMatchObject({
		agentId: replacement.agentId,
		relativePath: "new/location",
	});
});

test("a queued backup cannot dispatch credentials after the source loses repository access", async () => {
	const { organizationId } = await createTestSession();
	const { agentId, volume } = await createTrustedFilesystemSource(organizationId);
	const repository = await createTestRepository({
		organizationId,
		type: "rest",
		config: { backend: "rest", url: "https://repo.test" },
		allowedAgentIds: ["local", agentId],
	});
	const schedule = await createTestBackupSchedule({
		organizationId,
		volumeId: volume.id,
		repositoryId: repository.id,
	});
	const target = requirePlan(executionPlanner.backup(organizationId, volume, repository));
	const dispatch = vi.spyOn(agentManager, "runBackup");
	db.transaction((tx) => replaceRepositoryAccess(tx, repository, ["local"]));

	await expect(
		withContext({ organizationId }, () =>
			backupExecutor.execute({
				jobId: "queued-revocation",
				target,
				schedule,
				volume,
				repository,
				signal: new AbortController().signal,
				onProgress: () => {},
			}),
		),
	).rejects.toThrow("access changed");
	expect(dispatch).not.toHaveBeenCalled();
});
