import { fromPartial } from "@total-typescript/shoehorn";
import { backupExecutor } from "~/server/modules/backups/backup-executor";
import { usersTable } from "~/server/db/schema";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { Effect } from "effect";
import { createAgentController } from "~/server/modules/agents/controller/server";
import { spawnLocalAgentProcess } from "~/server/modules/agents/local/process";
import { createApp } from "~/server/app";
import { config } from "~/server/core/config";
import { db } from "~/server/db/db";
import { agentsTable, repositoriesTable, volumesTable } from "~/server/db/schema";
import { createTestSession, createTestSessionWithGlobalAdmin } from "~/test/helpers/auth";
import { createTrustedFilesystemSource } from "~/server/modules/volumes/__tests__/trusted-filesystem-source.fixture";
import { validateTrustedRoot } from "~/server/modules/volumes/source-discovery";
import { agentManager, startLocalAgent } from "~/server/modules/agents/agents-manager";
import { agentsService } from "~/server/modules/agents/agents.service";
import { deriveLocalAgentToken, validateLocalAgentToken } from "~/server/modules/agents/helpers/tokens";
import { assertSharedInstanceConfiguration } from "~/server/modules/lifecycle/shared-instance";
import { generateShortId } from "~/server/utils/id";

const app = createApp();
const originalPolicy = config.sharedInstance;
const originalRemoteAgents = config.flags.enableRemoteAgents;
let alice: Awaited<ReturnType<typeof createTestSession>>;
let bob: Awaited<ReturnType<typeof createTestSession>>;

beforeAll(async () => {
	await createTestSessionWithGlobalAdmin();
	alice = await createTestSession();
	bob = await createTestSession();
});

beforeEach(() => {
	config.sharedInstance = { enabled: true, storageOrigins: ["https://storage.example.com"] };
	config.flags.enableRemoteAgents = true;
});

afterEach(async () => {
	config.sharedInstance = originalPolicy;
	config.flags.enableRemoteAgents = originalRemoteAgents;
	vi.restoreAllMocks();
	await db.delete(volumesTable);
	await db.delete(repositoriesTable);
	await db.delete(agentsTable);
});

const post = (path: string, body: unknown) =>
	app.request(path, {
		method: "POST",
		headers: { ...alice.headers, "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});

test("organization owners cannot create managed sources or probe host paths through direct APIs", async () => {
	const body = { sourceKind: "managed", name: "Host secrets", config: { backend: "directory", path: "/etc" } };
	expect((await post("/api/v1/volumes", body)).status).toBe(403);
	expect((await post("/api/v1/volumes/test-connection", { config: body.config })).status).toBe(403);
	expect(
		(
			await app.request("/api/v1/volumes/filesystem/browse?agentId=local&rootId=local-filesystem", {
				headers: alice.headers,
			})
		).status,
	).toBe(403);
	expect(await db.query.volumesTable.findMany()).toHaveLength(0);
});

test("cannot create host repositories or import a configuration to bypass the policy", async () => {
	expect(
		(await post("/api/v1/repositories", { name: "Host files", config: { backend: "local", path: "/etc" } })).status,
	).toBe(403);
	expect(
		(
			await post("/api/v1/system/config-import", {
				encryptedConfig: "not-even-decrypted",
				exportPassphrase: "long-enough-passphrase",
			})
		).status,
	).toBe(403);
	expect(await db.query.repositoriesTable.findMany()).toHaveLength(0);
});

test("does not reveal operator rclone remotes", async () => {
	const { listRcloneRemotes } = await import("~/server/utils/rclone");
	await expect(listRcloneRemotes()).rejects.toThrow(/rclone/);
});

test("local enrollment, startup and token replay are rejected", async () => {
	await expect(startLocalAgent()).rejects.toThrow(/filesystem access/);
	await expect(agentsService.ensureLocalAgent()).rejects.toThrow(/filesystem access/);
	expect(await validateLocalAgentToken(await deriveLocalAgentToken())).toBeNull();
});

test("local dispatch and process startup report recoverable policy failures", async () => {
	const controller = createAgentController(() => {});
	const runtime = { localAgent: null };
	const operations = [
		controller.sendBackup("local", fromPartial({})),
		controller.runFilesystemCommand("local", alice.organizationId, fromPartial({})),
		controller.runResticCommand("local", fromPartial({})),
		Effect.scoped(spawnLocalAgentProcess(runtime, "http://localhost")),
	];

	for (const operation of operations) {
		const result = await Effect.runPromise(Effect.result(operation));
		expect(result).toMatchObject({ _tag: "Failure", failure: { statusCode: 403 } });
	}
	expect(runtime.localAgent).toBeNull();
});

test("remote machine roots are scoped to the signed-in organization", async () => {
	const owned = await createTrustedFilesystemSource(alice.organizationId);
	const foreign = await createTrustedFilesystemSource(bob.organizationId);

	await expect(validateTrustedRoot(owned.agentId, "photos", alice.organizationId)).resolves.toMatchObject({
		id: "photos",
	});
	await expect(validateTrustedRoot(foreign.agentId, "photos", alice.organizationId)).rejects.toThrow(/not found/);
	const response = await app.request("/api/v1/volumes/source-machines", { headers: alice.headers });
	expect(response.status).toBe(200);
	expect((await response.json()).map((machine: { id: string }) => machine.id)).toEqual([owned.agentId]);
});

test("an owned remote source can be created while forging another organization's machine is rejected", async () => {
	const owned = await createTrustedFilesystemSource(alice.organizationId);
	const foreign = await createTrustedFilesystemSource(bob.organizationId);
	vi.spyOn(agentManager, "runFilesystemCommand").mockReturnValue(
		Effect.succeed({ name: "filesystem.statfs", result: { total: 100, used: 0, free: 100 } }),
	);
	const body = {
		sourceKind: "filesystem",
		name: "Tenant source",
		agentId: owned.agentId,
		trustedRootId: "photos",
		relativePath: "family",
	};
	expect((await post("/api/v1/volumes", body)).status).toBe(201);
	expect((await post("/api/v1/volumes", { ...body, name: "Other source", agentId: foreign.agentId })).status).toBe(
		404,
	);
});

test("capabilities advertise only shared-compatible backends", async () => {
	const response = await app.request("/api/v1/system/info", { headers: alice.headers });
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		capabilities: { volumeBackends: [], repositoryBackends: ["local", "s3", "r2"] },
	});
});

test("without approved cloud origins only an owned machine can store a repository", async () => {
	config.sharedInstance.storageOrigins = [];
	const info = await app.request("/api/v1/system/info", { headers: alice.headers });
	expect(await info.json()).toMatchObject({ capabilities: { repositoryBackends: ["local"] } });

	const { agentId } = await createTrustedFilesystemSource(alice.organizationId);
	const foreign = await createTrustedFilesystemSource(bob.organizationId);
	await db
		.update(agentsTable)
		.set({
			capabilities: { trustedRoots: [{ id: "disk", label: "Disk", canStoreRepository: true, canBackup: false }] },
		})
		.where(eq(agentsTable.id, agentId));
	vi.spyOn(agentManager, "isAgentReady").mockReturnValue(true);
	const dispatch = vi
		.spyOn(agentManager, "runResticCommand")
		.mockReturnValue(Effect.succeed({ success: true, error: null }));
	const body = { name: "Agent storage", config: { backend: "local", trustedRootId: "disk", path: "data" } };

	expect((await post("/api/v1/repositories", { ...body, agentId: foreign.agentId })).status).toBe(404);
	expect(dispatch).not.toHaveBeenCalled();
	expect((await post("/api/v1/repositories", { ...body, agentId })).status).toBe(201);
	expect(dispatch).toHaveBeenCalledWith(
		agentId,
		expect.objectContaining({ organizationId: alice.organizationId, command: { name: "restic.init" } }),
	);
	await expect(assertSharedInstanceConfiguration()).resolves.toBeUndefined();
});

test("shared startup rejects incompatible saved resources without removing them", async () => {
	await expect(assertSharedInstanceConfiguration()).resolves.toBeUndefined();
	const [volume] = await db
		.insert(volumesTable)
		.values({
			name: "Old local source",
			shortId: generateShortId(),
			organizationId: alice.organizationId,
			type: "directory",
			config: { backend: "directory", path: "/private" },
		})
		.returning();
	await expect(assertSharedInstanceConfiguration()).rejects.toThrow(/cannot start/);
	expect(await db.query.volumesTable.findFirst({ where: { id: volume.id } })).toBeDefined();
});

test("server-local restores are rejected before snapshot lookup or agent dispatch", async () => {
	const shortId = generateShortId();
	await db.insert(repositoriesTable).values({
		id: crypto.randomUUID(),
		shortId,
		name: "Tenant repository",
		organizationId: alice.organizationId,
		type: "s3",
		config: {
			backend: "s3",
			endpoint: "https://storage.example.com",
			bucket: "tenant-backups",
			accessKeyId: "tenant-key",
			secretAccessKey: "tenant-secret",
		},
	});
	const response = await post(`/api/v1/repositories/${shortId}/restore`, {
		snapshotId: "snapshot",
		targetPath: "/tmp/data",
	});
	expect(response.status).toBe(403);
});

test("a remote backup still dispatches only the owned source and approved repository", async () => {
	const { agentId, volume } = await createTrustedFilesystemSource(alice.organizationId);
	const [repository] = await db
		.insert(repositoriesTable)
		.values({
			id: crypto.randomUUID(),
			shortId: generateShortId(),
			name: "Approved store",
			organizationId: alice.organizationId,
			type: "s3",
			config: {
				backend: "s3",
				endpoint: "https://storage.example.com",
				bucket: "tenant-backups",
				accessKeyId: "tenant-key",
				secretAccessKey: "tenant-secret",
			},
		})
		.returning();
	const unavailable = { status: "unavailable" as const, error: new Error("Test agent is offline") };
	const dispatch = vi.spyOn(agentManager, "runBackup").mockResolvedValue(unavailable);

	const result = await backupExecutor.execute(
		fromPartial({
			jobId: "test-job",
			scheduleId: 1,
			organizationId: alice.organizationId,
			volume,
			repository,
			signal: new AbortController().signal,
			onProgress: () => {},
			schedule: {
				shortId: "schedule",
				customResticParams: [],
				backupWebhooks: null,
				includePaths: [""],
				includePatterns: [],
				excludePatterns: [],
				excludeIfPresent: [],
			},
		}),
	);

	expect(result).toBe(unavailable);
	expect(dispatch).toHaveBeenCalledWith(
		agentId,
		expect.objectContaining({
			payload: expect.objectContaining({
				organizationId: alice.organizationId,
				source: { rootId: "photos", relativePath: "family" },
				repositoryConfig: expect.objectContaining({ backend: "s3", endpoint: "https://storage.example.com" }),
			}),
		}),
	);
});

test("shared startup cannot expose first-administrator signup on an empty instance", async () => {
	const admins = await db.query.usersTable.findMany({ where: { role: "admin" } });
	for (const admin of admins) await db.update(usersTable).set({ role: "user" }).where(eq(usersTable.id, admin.id));
	try {
		await expect(assertSharedInstanceConfiguration()).rejects.toThrow(/administrator/);
	} finally {
		for (const admin of admins)
			await db.update(usersTable).set({ role: "admin" }).where(eq(usersTable.id, admin.id));
	}
});
