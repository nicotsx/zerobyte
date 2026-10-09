import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { eq } from "drizzle-orm";
import { config } from "~/server/core/config";
import { db, sqlite } from "~/server/db/db";
import {
	repositoryLocksTable,
	repositoryLockWaitersTable,
	tasksTable,
	usersTable,
	volumesTable,
} from "~/server/db/schema";
import { createTestSession, createTestSessionWithRegularMember } from "~/test/helpers/auth";
import { cryptoUtils } from "~/server/utils/crypto";
import { withContext } from "~/server/core/request-context";
import { volumeService } from "~/server/modules/volumes/volume.service";
import { withVolumeOperation } from "~/server/modules/volumes/volume-activity";
import {
	encryptPayload,
	fixturePassphrase,
	loadEncryptedConfig,
	loadPayload,
	requestConfigImport,
} from "./config-transfer-test-helpers";
import { seedConfig } from "./config-transfer-fixture-test-helpers";
import { loadConfigState } from "./config-transfer-state-test-helpers";

vi.mock("node:fs/promises", async (original) => ({ ...(await original<typeof fs>()) }));

beforeEach(() => {
	config.webhookAllowedOrigins = ["https://example.com", "https://hooks.slack.example.test"];
	vi.spyOn(cryptoUtils, "sealSecret").mockImplementation(async (value) => `encv1:test:${value}`);
	vi.spyOn(cryptoUtils, "resolveSecret").mockImplementation(async (value) =>
		value.startsWith("encv1:test:") ? value.slice("encv1:test:".length) : value,
	);
});

afterEach(() => {
	config.webhookAllowedOrigins = [];
	vi.restoreAllMocks();
});

const seedTarget = async () => {
	const session = await createTestSession();
	const seeded = await seedConfig(session.organizationId);

	await db
		.update(volumesTable)
		.set({ status: "unmounted" })
		.where(eq(volumesTable.organizationId, session.organizationId));

	await db.update(usersTable).set({ hasDownloadedResticPassword: true }).where(eq(usersTable.id, session.user.id));

	return { ...session, ...seeded };
};

const replace = async (headers: Record<string, string>, encryptedConfig?: string) =>
	requestConfigImport(headers, encryptedConfig ?? (await loadEncryptedConfig()), fixturePassphrase, true);

const seedTask = (organizationId: string, status: string) => {
	const id = crypto.randomUUID();

	db.insert(tasksTable)
		.values({
			id,
			organizationId,
			kind: "backup",
			status,
			resourceType: "backup_schedule",
			resourceId: "old-schedule",
			input: {},
		})
		.run();

	return id;
};

test("replacement requires explicit opt-in and preserves other organizations and accounts", async () => {
	const target = await seedTarget();
	const foreign = await seedTarget();
	const foreignState = await loadConfigState(foreign.organizationId);
	const originalMembers = await db.query.member.findMany();
	const originalSessions = await db.query.sessionsTable.findMany();
	const historyId = seedTask(target.organizationId, "succeeded");
	const foreignHistoryId = seedTask(foreign.organizationId, "running");

	expect((await requestConfigImport(target.headers, await loadEncryptedConfig())).status).toBe(409);
	expect((await replace(target.headers)).status).toBe(200);

	const state = await loadConfigState(target.organizationId);
	expect(state.repositories.map((repository) => repository.name)).toEqual([
		"Fixture Mirror Repository",
		"Fixture Primary Repository",
	]);
	expect(state.volumes.map((volume) => volume.name)).toEqual(["Fixture Volume"]);
	expect(state.backupScheduleMirrors).toHaveLength(1);
	expect(state.backupScheduleNotifications).toHaveLength(1);
	expect(await db.query.tasksTable.findFirst({ where: { id: historyId } })).toBeUndefined();
	expect(await db.query.tasksTable.findFirst({ where: { id: foreignHistoryId } })).toBeDefined();
	expect(await loadConfigState(foreign.organizationId)).toEqual(foreignState);
	expect(await db.query.member.findMany()).toEqual(originalMembers);
	expect(await db.query.sessionsTable.findMany()).toEqual(originalSessions);
	expect(await db.query.usersTable.findFirst({ where: { id: target.user.id } })).toBeDefined();

	const org = await db.query.organization.findFirst({ where: { id: target.organizationId } });
	const payload = await loadPayload();
	expect(org?.metadata?.resticPassword).toBe(`encv1:test:${payload.resticPassword}`);
	expect(org?.recoveryKeyExportedAt).toBeInstanceOf(Date);
	expect((await replace(target.headers)).status).toBe(200);
	expect(await loadConfigState(target.organizationId)).toEqual(state);
});

test.each(["passphrase", "payload"])(
	"invalid %s preserves existing configuration and recovery key",
	async (invalid) => {
		const target = await seedTarget();
		const state = await loadConfigState(target.organizationId);
		const org = await db.query.organization.findFirst({ where: { id: target.organizationId } });
		const encrypted = invalid === "passphrase" ? await loadEncryptedConfig() : await encryptPayload({ version: 1 });

		const response = await requestConfigImport(
			target.headers,
			encrypted,
			invalid === "passphrase" ? "wrong-passphrase" : fixturePassphrase,
			true,
		);

		expect(response.status).toBe(400);
		expect(await loadConfigState(target.organizationId)).toEqual(state);
		expect(await db.query.organization.findFirst({ where: { id: target.organizationId } })).toEqual(org);
	},
);

test("replacement requires an authenticated organization administrator", async () => {
	const target = await createTestSessionWithRegularMember();
	const encryptedConfig = await loadEncryptedConfig();

	expect((await replace({}, encryptedConfig)).status).toBe(401);
	expect((await replace(target.headers, encryptedConfig)).status).toBe(403);
});

test.each(["queued", "running", "cancelling"])(
	"replacement rejects %s tasks without changing configuration",
	async (status) => {
		const target = await seedTarget();
		const state = await loadConfigState(target.organizationId);
		seedTask(target.organizationId, status);

		expect((await replace(target.headers)).status).toBe(409);
		expect(await loadConfigState(target.organizationId)).toEqual(state);
	},
);

test.each(["lock", "waiter"])("replacement rejects live repository %s", async (kind) => {
	const target = await seedTarget();
	const repository = await db.query.repositoriesTable.findFirst({ where: { organizationId: target.organizationId } });
	if (!repository) throw new Error("Missing repository");

	const now = Date.now();
	const row = {
		id: crypto.randomUUID(),
		repositoryId: repository.id,
		type: "exclusive" as const,
		operation: "check",
		ownerId: "test",
		expiresAt: now + 30_000,
		heartbeatAt: now,
	};

	if (kind === "lock")
		db.insert(repositoryLocksTable)
			.values({ ...row, acquiredAt: now })
			.run();
	else
		db.insert(repositoryLockWaitersTable)
			.values({ ...row, requestedAt: now })
			.run();

	expect((await replace(target.headers)).status).toBe(409);
});

test("replacement requires volumes to be unmounted", async () => {
	const target = await seedTarget();
	await db
		.update(volumesTable)
		.set({ status: "mounted" })
		.where(eq(volumesTable.organizationId, target.organizationId));

	const response = await replace(target.headers);

	expect(response.status).toBe(409);
	expect((await response.json()).message).toContain("Unmount all network volumes");
});

test("replacement rejects a volume operation on an unmounted volume and allows import after cleanup", async () => {
	const target = await seedTarget();

	await withVolumeOperation(target.organizationId, async () => {
		expect((await replace(target.headers)).status).toBe(409);
	});

	expect((await replace(target.headers)).status).toBe(200);
});

test("replacement rechecks active work after decrypting and preparing the payload", async () => {
	const target = await seedTarget();
	const state = await loadConfigState(target.organizationId);
	vi.mocked(cryptoUtils.sealSecret).mockImplementationOnce(async (value) => {
		seedTask(target.organizationId, "running");
		return `encv1:test:${value}`;
	});

	expect((await replace(target.headers)).status).toBe(409);
	expect(await loadConfigState(target.organizationId)).toEqual(state);
});

test("replacement rolls back deletions, history and recovery key if inserting fails", async () => {
	const target = await seedTarget();
	const state = await loadConfigState(target.organizationId);
	const org = await db.query.organization.findFirst({ where: { id: target.organizationId } });
	const historyId = seedTask(target.organizationId, "failed");
	sqlite.run(
		`CREATE TEMP TRIGGER reject_config_import BEFORE INSERT ON repositories_table WHEN NEW.name = 'Fixture Primary Repository' BEGIN SELECT RAISE(ABORT, 'test insertion failure'); END`,
	);

	try {
		expect((await replace(target.headers)).status).toBe(500);
		expect(await loadConfigState(target.organizationId)).toEqual(state);
		expect(await db.query.organization.findFirst({ where: { id: target.organizationId } })).toEqual(org);
		expect(await db.query.tasksTable.findFirst({ where: { id: historyId } })).toBeDefined();
	} finally {
		sqlite.run("DROP TRIGGER reject_config_import");
	}
});

test("idle directory sources can be replaced while keeping their physical files", async () => {
	const target = await seedTarget();
	const root = await fs.mkdtemp(join(tmpdir(), "zerobyte-config-replace-"));
	const backupFile = join(root, "backup-data");

	await fs.writeFile(backupFile, "physical backup data");

	await db
		.update(volumesTable)
		.set({ type: "directory", config: { backend: "directory", path: root }, status: "mounted" })
		.where(eq(volumesTable.organizationId, target.organizationId));

	try {
		expect((await replace(target.headers)).status).toBe(200);
		expect(await fs.readFile(backupFile, "utf8")).toBe("physical backup data");
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("a real volume health check blocks replacement until the backend operation and status update finish", async () => {
	const target = await seedTarget();
	await db
		.update(volumesTable)
		.set({ type: "directory", config: { backend: "directory", path: "/tmp" } })
		.where(eq(volumesTable.organizationId, target.organizationId));

	const volume = await db.query.volumesTable.findFirst({ where: { organizationId: target.organizationId } });
	if (!volume) throw new Error("Missing volume");

	const access = Promise.withResolvers<void>();
	vi.spyOn(fs, "access").mockImplementationOnce(() => access.promise);
	const healthCheck = withContext({ organizationId: target.organizationId }, () =>
		volumeService.checkHealth(volume.shortId),
	);

	try {
		expect((await replace(target.headers)).status).toBe(409);
	} finally {
		access.resolve();
		await healthCheck;
	}

	expect((await replace(target.headers)).status).toBe(200);
});
