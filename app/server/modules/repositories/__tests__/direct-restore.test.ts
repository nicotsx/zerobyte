import { replaceRepositoryAccess } from "~/server/db/repository-access";
import { useBuiltinRepositoryAgent } from "~/test/helpers/repository-agent";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { afterEach, expect, test, vi } from "vitest";
import { createApp } from "~/server/app";
import { auth } from "~/server/lib/auth";
import { repoMutex } from "~/server/core/repository-mutex";
import { config } from "~/server/core/config";
import { withContext } from "~/server/core/request-context";
import { restic } from "~/server/core/restic";
import { repositorySecrets } from "~/server/core/repository-secrets";
import { db } from "~/server/db/db";
import { agentsTable, volumesTable } from "~/server/db/schema";
import { taskStore } from "~/server/modules/tasks/tasks.store";
import { agentManager } from "~/server/modules/agents/agents-manager";
import {
	createTestSession,
	createTestSessionWithOrgAdmin,
	createTestSessionWithRegularMember,
} from "~/test/helpers/auth";
import { createTestBackupSchedule } from "~/test/helpers/backup";
import { createTestRepository } from "~/test/helpers/repository";
import { createTestVolume } from "~/test/helpers/volume";
import { encryptRepositoryConfig } from "../repository-config-secrets";
import { repositoriesService } from "../repositories.service";
import { getSnapshotRestorePlan, planRestoreDestination } from "../helpers/restore-plan";
import { withControllerDeployment } from "~/test/helpers/deployment";

useBuiltinRepositoryAgent();

afterEach(() => vi.restoreAllMocks());

const setup = async (
	{ linked = true, useLocalRepository = false, recordBackup = true, allowRestore = true, rewritten = false } = {},
	createSession: typeof createTestSessionWithRegularMember = createTestSession,
) => {
	const session = await createSession();
	const { organizationId, user } = session;
	vi.spyOn(config, "flags", "get").mockReturnValue({ ...config.flags, enableRemoteAgents: true });

	const agentId = crypto.randomUUID();
	await db.insert(agentsTable).values({
		id: agentId,
		name: "The NAS",
		kind: "remote",
		organizationId,
		capabilities: {
			restore: true,
			restoreSandbox: "container",
			trustedRoots: [
				{ id: "recovery", label: "Recovery", canBackup: false, canRestore: allowRestore },
				{ id: "data", label: "Data", canBackup: true },
			],
		},
	});
	const repositoryConfig = await encryptRepositoryConfig({
		backend: "rest",
		url: "https://repository.example.test/backup",
		isExistingRepository: true,
		customPassword: "repository-password",
	});
	const repository = await createTestRepository(
		useLocalRepository
			? { organizationId }
			: { organizationId, type: "rest", allowedAgentIds: ["local", agentId], config: repositoryConfig },
	);
	const volume = await createTestVolume({
		organizationId,
		agentId,
		sourceKind: "filesystem",
		config: null,
		type: null,
		trustedRootId: "data",
		relativePath: "",
	});
	const schedule = await createTestBackupSchedule({
		organizationId,
		repositoryId: repository.id,
		volumeId: volume.id,
	});
	const snapshotId = "12345678";
	const fullSnapshotId = snapshotId.padEnd(64, "a");

	if (recordBackup) {
		const backup = taskStore.create({
			organizationId,
			resourceType: "backup_schedule",
			resourceId: schedule.shortId,
			targetDisplayName: schedule.name,
			targetAgentId: agentId,
			input: { kind: "backup", scheduleId: schedule.id, scheduleShortId: schedule.shortId, manual: false },
		});
		taskStore.markRunning(backup.id);
		taskStore.complete(backup.id, {
			kind: "backup",
			exitCode: 0,
			warningDetails: null,
			result: {
				message_type: "summary",
				snapshot_id: fullSnapshotId,
				files_new: 1,
				files_changed: 0,
				files_unmodified: 0,
				dirs_new: 0,
				dirs_changed: 0,
				dirs_unmodified: 0,
				data_blobs: 1,
				tree_blobs: 1,
				data_added: 1,
				total_files_processed: 1,
				total_bytes_processed: 1,
				total_duration: 1,
			},
		});
	}

	const paths = ["/data/photos", "/srv/documents"];
	vi.spyOn(restic, "snapshots").mockReturnValue(
		Effect.succeed([
			{
				id: rewritten ? snapshotId.padEnd(64, "b") : fullSnapshotId,
				...(rewritten && { original: fullSnapshotId }),
				short_id: snapshotId,
				hostname: "nas",
				time: new Date().toISOString(),
				paths,
				tags: linked ? ["extra-tag", schedule.shortId] : [],
			},
		]),
	);
	vi.spyOn(agentManager, "isAgentReady").mockReturnValue(true);
	const checkRestore = vi
		.spyOn(agentManager, "runFilesystemCommand")
		.mockReturnValue(Effect.succeed({ name: "filesystem.checkRestore", result: true }));
	const startRestore = vi.spyOn(agentManager, "startRestore").mockResolvedValue({
		status: "started",
		result: Promise.resolve({
			status: "completed",
			result: { message_type: "summary", files_restored: 1, files_skipped: 0 },
		}),
	});

	const inOrganization = <T>(run: () => Promise<T>) => withContext({ organizationId, userId: user.id }, run);
	const details = () =>
		inOrganization(() => repositoriesService.getSnapshotDetailsWithRestorePlan(repository.shortId, snapshotId));
	const restore = (options?: Parameters<typeof repositoriesService.restoreSnapshot>[2]) =>
		inOrganization(() => repositoriesService.restoreSnapshot(repository.shortId, snapshotId, options));

	return {
		session,
		snapshotId,
		agentId,
		organizationId,
		repository,
		volume,
		details,
		restore,
		paths,
		startRestore,
		fullSnapshotId,
		checkRestore,
		inOrganization,
	};
};

const app = createApp();

const apiKeyHeaders = async ({
	user,
	organizationId,
}: Awaited<ReturnType<typeof createTestSessionWithRegularMember>>) => {
	const key = await auth.api.createApiKey({
		body: { name: "Restore test", userId: user.id, metadata: { organizationId }, rateLimitEnabled: false },
	});
	return { "x-api-key": key.key };
};

const requestRestore = (
	{ repository, snapshotId, agentId }: Awaited<ReturnType<typeof setup>>,
	headers: Record<string, string>,
) =>
	app.request(`/api/v1/repositories/${repository.shortId}/restore`, {
		method: "POST",
		headers: { ...headers, "Content-Type": "application/json" },
		body: JSON.stringify({ snapshotId, targetAgentId: agentId }),
	});

test.each([
	["member", createTestSessionWithRegularMember],
	["admin", createTestSessionWithOrgAdmin],
	["owner", createTestSession],
] as const)(
	"accepts source restores from a repository organization %s by session and API key",
	async (_, createSession) => {
		const fixture = await setup({}, createSession);
		const { session, startRestore, organizationId, agentId } = fixture;
		for (const headers of [session.headers, await apiKeyHeaders(session)]) {
			const response = await requestRestore(fixture, headers);
			expect(response.status).toBe(202);
			const { restoreId } = await response.json();
			await vi.waitFor(() =>
				expect(taskStore.findById({ organizationId, taskId: restoreId })).toMatchObject({
					status: "succeeded",
					targetAgentId: agentId,
				}),
			);
		}
		expect(startRestore).toHaveBeenCalledTimes(2);
	},
);

test("rejects anonymous and other-organization restores before snapshot lookup or agent dispatch", async () => {
	const fixture = await setup();
	const other = await createTestSession();
	expect((await requestRestore(fixture, {})).status).toBe(401);
	for (const headers of [other.headers, await apiKeyHeaders(other)]) {
		expect((await requestRestore(fixture, headers)).status).toBe(404);
	}
	expect(restic.snapshots).not.toHaveBeenCalled();
	expect(fixture.checkRestore).not.toHaveBeenCalled();
	expect(fixture.startRestore).not.toHaveBeenCalled();
});

test("follows repeated Restic tag changes only in the repository that recorded the backup", async () => {
	const { repository, organizationId, fullSnapshotId, details, inOrganization, agentId } = await setup();
	const { snapshot } = await details();
	const other = await createTestRepository({ organizationId });
	const secondId = "b".repeat(64);
	const thirdId = "c".repeat(64);
	taskStore.recordSnapshotTagChanges(other, { [fullSnapshotId]: secondId });
	expect((await details()).restore.sourceMachine.status).toBe("available");

	const tag = vi.spyOn(restic, "tagSnapshots");
	for (const [oldId, newId] of [
		[fullSnapshotId, secondId],
		[secondId, thirdId],
	] as const) {
		tag.mockReturnValue(Effect.succeed({ success: true, changes: { [oldId]: newId } }));
		const { taskId } = await inOrganization(() =>
			repositoriesService.tagSnapshots(repository.shortId, [oldId], { add: ["keep"] }),
		);
		await vi.waitFor(() => expect(taskStore.findById({ organizationId, taskId })?.status).toBe("succeeded"));
		vi.mocked(restic.snapshots).mockReturnValue(
			Effect.succeed([{ ...snapshot, id: newId, short_id: newId.slice(0, 8) }]),
		);
		const plan = await inOrganization(() =>
			repositoriesService.getSnapshotDetailsWithRestorePlan(repository.shortId, newId),
		);
		expect(plan.restore.sourceMachine).toMatchObject({ status: "available", id: agentId });
	}
});

test("a dormant server grant never enables a local restore", async () => {
	const { repository, fullSnapshotId, snapshotId, paths } = await setup();
	await withControllerDeployment(async () => {
		const plan = await getSnapshotRestorePlan(repository, {
			id: fullSnapshotId,
			short_id: snapshotId,
			paths,
			tags: [],
		});
		expect(plan.serverOriginalLocationUnavailableReason).toContain("does not have access");
		expect(() => planRestoreDestination(repository, {})).toThrow("built-in agent is unavailable");
	});
});

test("offers only the snapshot source and passes each original path to the agent", async () => {
	const { agentId, details, restore, paths, startRestore, fullSnapshotId } = await setup();
	const organizationPassword = vi.spyOn(repositorySecrets, "getOrganizationResticPassword");

	expect((await details()).restore).toMatchObject({
		queryBasePath: "/",
		serverOriginalLocationUnavailableReason: expect.any(String),
		sourceMachine: {
			status: "available",
			id: agentId,
			name: "The NAS",
			roots: [{ id: "recovery", label: "Recovery" }],
		},
	});

	await restore({ targetAgentId: agentId });
	await vi.waitFor(() =>
		expect(startRestore).toHaveBeenCalledWith(
			agentId,
			expect.objectContaining({
				payload: expect.objectContaining({
					target: "/",
					snapshotId: fullSnapshotId,
					runtime: { password: "repository-password" },
					options: expect.objectContaining({ include: paths }),
				}),
			}),
		),
	);
	expect(organizationPassword).not.toHaveBeenCalled();
});

test("a rejected original location still allows restores to an approved recovery folder", async () => {
	const { agentId, organizationId, paths, details, restore, checkRestore, startRestore } = await setup();
	checkRestore.mockReturnValue(Effect.succeed({ name: "filesystem.checkRestore", result: false }));
	expect((await details()).restore.sourceMachine).toMatchObject({
		status: "available",
		originalLocationUnavailableReason: expect.stringContaining("another folder"),
	});
	expect(checkRestore).toHaveBeenCalledWith(agentId, organizationId, { name: "filesystem.checkRestore", paths });
	await expect(restore({ targetAgentId: agentId })).rejects.toThrow("another folder");
	expect(startRestore).not.toHaveBeenCalled();
	await restore({ targetAgentId: agentId, targetFolder: { rootId: "recovery", relativePath: "" } });
	await vi.waitFor(() => expect(startRestore).toHaveBeenCalledTimes(1));
	expect(checkRestore).toHaveBeenCalledTimes(2);
});

test("dispatches a custom restore as a root and relative path", async () => {
	const { agentId, organizationId, restore, startRestore } = await setup();

	const { restoreId } = await restore({
		targetAgentId: agentId,
		targetFolder: { rootId: "recovery", relativePath: "photos/" },
	});
	expect(taskStore.findById({ organizationId, taskId: restoreId })).toMatchObject({
		organizationId,
		targetAgentId: agentId,
		operationKey: "12345678",
		input: { target: "recovery/photos" },
	});

	await vi.waitFor(() =>
		expect(startRestore).toHaveBeenCalledWith(
			agentId,
			expect.objectContaining({
				payload: expect.objectContaining({ organizationId, target: "photos", targetRootId: "recovery" }),
			}),
		),
	);
});

test("rejects a different agent, a backup-only root, and an offline source", async () => {
	const { agentId, restore, startRestore } = await setup();

	await expect(restore({ targetAgentId: "another-agent" })).rejects.toThrow("requested source machine");
	await expect(
		restore({ targetAgentId: agentId, targetFolder: { rootId: "data", relativePath: "" } }),
	).rejects.toThrow("does not allow restores");
	vi.mocked(agentManager.isAgentReady).mockImplementation((id) => id === "local");
	await expect(restore({ targetAgentId: agentId })).rejects.toThrow("offline");

	expect(startRestore).not.toHaveBeenCalled();
});

test.each([{ linked: false }, { useLocalRepository: true }, { recordBackup: false }, { rewritten: true }])(
	"omits remote restore when the repository or snapshot provenance is ineligible (%j)",
	async (options) => {
		const { agentId, details, restore, startRestore } = await setup(options);

		expect((await details()).restore).toMatchObject({
			sourceMachine: { status: "unavailable" },
			serverOriginalLocationUnavailableReason: expect.any(String),
		});
		await expect(restore({ targetAgentId: agentId })).rejects.toThrow("requested source machine");
		expect(startRestore).not.toHaveBeenCalled();
	},
);

test("rejects original server restore for a snapshot without a matching backup job", async () => {
	const { details, restore } = await setup({ linked: false });
	const { serverOriginalLocationUnavailableReason } = (await details()).restore;
	expect(serverOriginalLocationUnavailableReason).toContain("source is not on this server");

	await expect(restore({ targetPath: "/" })).rejects.toMatchObject({
		message: serverOriginalLocationUnavailableReason,
	});
});

test("moving a source does not transfer direct restore eligibility for older snapshots", async () => {
	const { agentId, organizationId, volume, details, restore, startRestore } = await setup();
	const replacementId = crypto.randomUUID();
	const agent = await db.query.agentsTable.findFirst({ where: { id: agentId } });
	if (!agent) throw new Error("Expected the original agent");
	await db.insert(agentsTable).values({
		id: replacementId,
		organizationId,
		name: "Replacement NAS",
		kind: "remote",
		capabilities: agent.capabilities,
	});
	await db.update(volumesTable).set({ agentId: replacementId }).where(eq(volumesTable.id, volume.id));

	expect((await details()).restore.sourceMachine.status).toBe("unavailable");
	await expect(restore({ targetAgentId: replacementId })).rejects.toThrow("requested source machine");
	await expect(restore({ targetAgentId: agentId })).rejects.toThrow("requested source machine");
	expect(startRestore).not.toHaveBeenCalled();
});

test("the restore plan explains how to enable restores for an eligible machine with no writable roots", async () => {
	const { details, restore, agentId, startRestore } = await setup({ allowRestore: false });

	expect((await details()).restore).toMatchObject({
		sourceMachine: { status: "unavailable", reason: "The NAS has no restore-enabled folders.", needsSetup: true },
	});
	await expect(restore({ targetAgentId: agentId })).rejects.toThrow("requested source machine");
	expect(startRestore).not.toHaveBeenCalled();
});

test("the restore plan distinguishes a disconnected machine from one that needs setup", async () => {
	const { details } = await setup();
	vi.mocked(agentManager.isAgentReady).mockImplementation((id) => id === "local");

	expect((await details()).restore.sourceMachine).toEqual({
		status: "unavailable",
		name: "The NAS",
		reason: "The NAS is offline. Reconnect it and reload this page.",
		needsSetup: false,
	});
});

test.each(["source", "repository"])(
	"rechecks %s permissions after waiting for the repository lock",
	async (resource) => {
		const { agentId, repository, organizationId, details, restore, startRestore } = await setup();
		await details();
		const release = await repoMutex.acquireExclusive(repository.id, "check");
		let taskId: string;
		try {
			const result = await restore({
				targetAgentId: agentId,
				targetFolder: { rootId: "recovery", relativePath: "" },
			});
			taskId = result.restoreId;
			if (resource === "repository") {
				db.transaction((tx) => replaceRepositoryAccess(tx, repository, ["local"]));
			} else {
				await db
					.update(agentsTable)
					.set({ capabilities: { restore: false } })
					.where(eq(agentsTable.id, agentId));
			}
		} finally {
			release();
		}

		await vi.waitFor(() => expect(taskStore.findById({ organizationId, taskId })?.status).toBe("failed"));
		expect(startRestore).not.toHaveBeenCalled();
	},
);

test("checks the selected paths once before dispatching an original source restore", async () => {
	const { agentId, restore, startRestore, checkRestore, organizationId } = await setup();
	const include = ["/data/photos/album"];
	await restore({ targetAgentId: agentId, include });
	expect(checkRestore).toHaveBeenCalledWith(agentId, organizationId, {
		name: "filesystem.checkRestore",
		paths: include,
	});
	await vi.waitFor(() => expect(startRestore.mock.calls[0]?.[1].payload.options.include).toEqual(include));
	expect(checkRestore).toHaveBeenCalledTimes(1);
});

test("older agents with writable folders still need sandbox support for direct restore", async () => {
	const { agentId, details, restore, startRestore } = await setup();
	await db
		.update(agentsTable)
		.set({
			capabilities: {
				restore: true,
				trustedRoots: [{ id: "recovery", label: "Recovery", canBackup: false, canRestore: true }],
			},
		})
		.where(eq(agentsTable.id, agentId));
	expect((await details()).restore.sourceMachine).toMatchObject({
		status: "unavailable",
		reason: expect.stringContaining("zerobyte-agent check"),
		needsSetup: false,
	});
	await expect(restore({ targetAgentId: agentId })).rejects.toThrow("requested source machine");
	expect(startRestore).not.toHaveBeenCalled();
});
