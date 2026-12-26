import { useBuiltinRepositoryAgent } from "~/test/helpers/repository-agent";
import * as fs from "node:fs/promises";
import fsRuntime from "node:fs/promises";
import * as os from "node:os";
import { tmpdir } from "node:os";
import * as nodeRuntime from "@zerobyte/core/node";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Effect } from "effect";
import { eq } from "drizzle-orm";
import { config } from "~/server/core/config";
import { repositoryWithAccess } from "~/server/db/repository-access";
import { db, sqlite } from "~/server/db/db";
import {
	agentsTable,
	repositoryLocksTable,
	repositoryLockWaitersTable,
	tasksTable,
	usersTable,
	volumesTable,
} from "~/server/db/schema";
import { createTestSession, createTestSessionWithRegularMember } from "~/test/helpers/auth";
import { cryptoUtils } from "~/server/utils/crypto";
import { withContext } from "~/server/core/request-context";
import * as restorePlan from "~/server/modules/repositories/helpers/restore-plan";
import { repositoriesService } from "~/server/modules/repositories/repositories.service";
import { LOCAL_AGENT_ID } from "~/server/modules/agents/constants";
import { createBackupCommand } from "~/server/modules/backups/commands/backup-command";
import { commands } from "~/server/modules/backups/commands";
import { validateBackupExecution } from "~/server/modules/backups/helpers/backup-lifecycle";
import { restic } from "~/server/core/restic";
import { agentManager } from "~/server/modules/agents/agents-manager";
import { cache, cacheKeys } from "~/server/utils/cache";
import { repoMutex } from "~/server/core/repository-mutex";
import { getVolumePath } from "~/server/modules/volumes/volume-host/paths";
import { volumeService } from "~/server/modules/volumes/volume.service";
import { withVolumeOperation } from "~/server/modules/volumes/volume-activity";
import {
	encryptPayload,
	fixturePassphrase,
	loadEncryptedConfig,
	loadPayload,
	loadV3Payload,
	loadV4Payload,
	requestConfigImport,
} from "./config-transfer-test-helpers";
import { seedConfig } from "./config-transfer-fixture-test-helpers";
import { loadConfigState } from "./config-transfer-state-test-helpers";
import { withLocalVolumeHost } from "~/test/helpers/volume-host";
import { withControllerDeployment } from "~/test/helpers/deployment";

useBuiltinRepositoryAgent();

vi.mock("node:fs/promises", async (original) => ({ ...(await original<typeof fs>()) }));
vi.mock("node:os", async (original) => ({ ...(await original<typeof os>()) }));
vi.mock("@zerobyte/core/node", async (original) => ({ ...(await original<typeof nodeRuntime>()) }));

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

const loadRecoveryState = async (organizationId: string) => {
	const [organization, secrets] = await Promise.all([
		db.query.organization.findFirst({ where: { id: organizationId } }),
		db.query.organizationSecretsTable.findFirst({ where: { organizationId } }),
	]);

	return { organization, secrets };
};

const replace = async (target: { headers: Record<string, string>; organizationId: string }, encryptedConfig?: string) =>
	requestConfigImport(
		target.headers,
		encryptedConfig ?? (await loadEncryptedConfig()),
		fixturePassphrase,
		true,
		target.organizationId,
	);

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

test("replacement rejects backup, retention and mirror commands prepared against the old schedule", async () => {
	const target = await seedTarget();
	const { organizationId, schedule } = target;
	const validated = await withContext({ organizationId }, () => validateBackupExecution(schedule.id, true));
	if (validated.type !== "success") throw new Error("Expected a valid backup");

	const { repository } = validated.context;
	const mirrorRepository = await db.query.repositoriesTable.findFirst({
		...repositoryWithAccess,
		where: { organizationId, name: "Parity Mirror Repository" },
	});
	if (!mirrorRepository) throw new Error("Missing mirror");

	const plan = {
		organizationId,
		scheduleId: schedule.id,
		scheduleShortId: schedule.shortId,
		targetDisplayName: schedule.name,
		trigger: "manual" as const,
		retentionPolicy: { keepDaily: 7 },
	};
	const mirror = { ...plan, sourceRepository: repository, mirrorRepository, customResticParams: [] };
	const prepared = [
		createBackupCommand({ context: validated.context, manual: true }),
		commands.createForget({ ...plan, repository }),
		commands.createMirrorSync(mirror),
		commands.createMirrorStatus(mirror),
	];

	expect((await replace(target)).status).toBe(200);
	for (const command of prepared) {
		expect(() => command.start()).toThrow("Backup schedule not found");
	}
	expect(await db.query.tasksTable.findMany({ where: { organizationId } })).toEqual([]);
});

test("repeated replacement disconnects only old remote machines and rebinds imported resources", async () => {
	const target = await seedTarget();
	const foreign = await createTestSession();
	const { organizationId } = target;
	const encrypted = await encryptPayload(await loadV3Payload());
	const disconnect = vi.spyOn(agentManager, "disconnectAgent").mockReturnValue(Effect.succeed(true));
	const oldId = crypto.randomUUID();
	const foreignId = crypto.randomUUID();

	await db.insert(agentsTable).values([
		{ id: oldId, organizationId, kind: "remote", name: "Remote workstation", credentialHash: "old" },
		{ id: foreignId, organizationId: foreign.organizationId, kind: "remote", name: "Other" },
	]);
	await db.insert(agentsTable).values({ id: LOCAL_AGENT_ID, kind: "local", name: "Local" }).onConflictDoNothing();

	let previousId: string = oldId;
	for (const attempt of [1, 2]) {
		expect((await replace(target, encrypted)).status).toBe(200);
		expect(disconnect).toHaveBeenCalledTimes(attempt);
		expect(disconnect).toHaveBeenLastCalledWith(previousId);

		const machines = await db.query.agentsTable.findMany({ where: { organizationId } });
		expect(machines).toHaveLength(1);
		const [machine] = machines;
		if (!machine) throw new Error("Missing machine");

		expect(machine.id).not.toBe(previousId);
		expect(machine).toMatchObject({ name: "Remote workstation", status: "offline", credentialHash: null });
		expect(
			await db.query.repositoriesTable.findFirst({
				where: { organizationId, name: "Workstation Repository" },
			}),
		).toMatchObject({ agentId: machine.id });
		expect(
			await db.query.volumesTable.findFirst({
				where: { organizationId, name: "Remote documents" },
			}),
		).toMatchObject({ agentId: machine.id });
		previousId = machine.id;
	}

	expect(await db.query.agentsTable.findFirst({ where: { id: foreignId } })).toBeDefined();
	expect(await db.query.agentsTable.findFirst({ where: { id: LOCAL_AGENT_ID } })).toBeDefined();
});

test("a disconnect failure warns without reporting the committed import as failed", async () => {
	const target = await seedTarget();
	const { organizationId } = target;
	await db.insert(agentsTable).values([
		{ id: crypto.randomUUID(), organizationId, kind: "remote", name: "One" },
		{ id: crypto.randomUUID(), organizationId, kind: "remote", name: "Two" },
	]);
	const disconnect = vi
		.spyOn(agentManager, "disconnectAgent")
		.mockReturnValueOnce(Effect.die(new Error("Disconnect failed")))
		.mockReturnValue(Effect.succeed(true));

	const response = await replace(target);

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		warnings: expect.arrayContaining([expect.stringContaining("could not be closed")]),
	});
	expect(disconnect).toHaveBeenCalledTimes(2);
	expect(await db.query.agentsTable.findMany({ where: { organizationId } })).toEqual([]);
});

test("a restore paused during destination validation cannot start after configuration replacement", async () => {
	const target = await seedTarget();
	const repository = await db.query.repositoriesTable.findFirst({
		where: { name: "Parity Primary Repository", organizationId: target.organizationId },
	});
	if (!repository) throw new Error("Missing repository");

	const encryptedConfig = await loadEncryptedConfig();
	const snapshotId = "stale-snapshot";
	cache.set(cacheKeys.repository.snapshots(repository.id), [
		{ id: snapshotId, short_id: snapshotId, paths: ["/source"], tags: [] },
	]);

	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();

	vi.spyOn(restorePlan, "assertServerOriginalRestoreAllowed").mockImplementation(async () => {
		entered.resolve();
		await resume.promise;
	});

	const startRestore = vi.spyOn(agentManager, "startRestore").mockResolvedValue({
		status: "unavailable",
		error: new Error("Unexpected stale restore execution"),
	});
	const removeFiles = vi.spyOn(fsRuntime, "rm");
	const restoring = withContext({ organizationId: target.organizationId }, () =>
		repositoriesService.restoreSnapshot(repository.shortId, snapshotId, {
			targetPath: "/",
			delete: true,
		}),
	);
	const rejectedRestore = expect(restoring).rejects.toMatchObject({ statusCode: 404 });
	await entered.promise;

	try {
		expect(
			await db.query.tasksTable.findFirst({ where: { organizationId: target.organizationId } }),
		).toBeUndefined();
		expect(
			await db.query.repositoryLocksTable.findFirst({ where: { repositoryId: repository.id } }),
		).toBeUndefined();
		expect((await replace(target, encryptedConfig)).status).toBe(200);
		expect(await db.query.repositoriesTable.findFirst({ where: { id: repository.id } })).toBeUndefined();
	} finally {
		resume.resolve();
	}

	const importedState = await loadConfigState(target.organizationId);
	const importedOrganization = await loadRecoveryState(target.organizationId);
	await rejectedRestore;

	expect(startRestore).not.toHaveBeenCalled();
	expect(removeFiles).not.toHaveBeenCalled();
	expect(await db.query.tasksTable.findFirst({ where: { organizationId: target.organizationId } })).toBeUndefined();
	expect(await loadConfigState(target.organizationId)).toEqual(importedState);
	expect(await loadRecoveryState(target.organizationId)).toEqual(importedOrganization);
});

test("replacement requires explicit opt-in and preserves other organizations and accounts", async () => {
	const target = await seedTarget();
	const foreign = await seedTarget();
	const foreignState = await loadConfigState(foreign.organizationId);
	const originalMembers = await db.query.member.findMany();
	const originalSessions = await db.query.sessionsTable.findMany();
	const historyId = seedTask(target.organizationId, "succeeded");
	const foreignHistoryId = seedTask(foreign.organizationId, "running");

	expect((await requestConfigImport(target.headers, await loadEncryptedConfig())).status).toBe(409);
	expect((await replace(target)).status).toBe(200);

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

	const { organization: org, secrets } = await loadRecoveryState(target.organizationId);
	const payload = await loadPayload();
	expect(secrets?.resticPassword).toBe(`encv1:test:${payload.resticPassword}`);
	expect(org?.recoveryKeyExportedAt).toBeInstanceOf(Date);
	expect((await replace(target)).status).toBe(200);
	expect(await loadConfigState(target.organizationId)).toEqual(state);
});

test.each(["passphrase", "payload"])(
	"invalid %s preserves existing configuration and recovery key",
	async (invalid) => {
		const target = await seedTarget();
		const state = await loadConfigState(target.organizationId);
		const org = await loadRecoveryState(target.organizationId);
		const encrypted = invalid === "passphrase" ? await loadEncryptedConfig() : await encryptPayload({ version: 1 });

		const response = await requestConfigImport(
			target.headers,
			encrypted,
			invalid === "passphrase" ? "wrong-passphrase" : fixturePassphrase,
			true,
			target.organizationId,
		);

		expect(response.status).toBe(400);
		expect(await loadConfigState(target.organizationId)).toEqual(state);
		expect(await loadRecoveryState(target.organizationId)).toEqual(org);
	},
);

test("replacement requires an authenticated organization administrator", async () => {
	const target = await createTestSessionWithRegularMember();
	const encryptedConfig = await loadEncryptedConfig();

	expect((await replace({ headers: {}, organizationId: target.organizationId }, encryptedConfig)).status).toBe(401);
	expect((await replace(target, encryptedConfig)).status).toBe(403);
});

test.each(["queued", "running", "cancelling"])(
	"replacement rejects %s tasks without changing configuration",
	async (status) => {
		const target = await seedTarget();
		const state = await loadConfigState(target.organizationId);
		seedTask(target.organizationId, status);

		expect((await replace(target)).status).toBe(409);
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

	expect((await replace(target)).status).toBe(409);
});

test("replacement requires volumes to be unmounted", async () => {
	const target = await seedTarget();
	await db
		.update(volumesTable)
		.set({ status: "mounted" })
		.where(eq(volumesTable.organizationId, target.organizationId));

	const response = await replace(target);

	expect(response.status).toBe(409);
	expect((await response.json()).message).toContain("Unmount all network volumes");
});

test("idle trusted filesystem sources do not require unsupported unmount operations", async () => {
	const target = await seedTarget();

	await db
		.update(volumesTable)
		.set({
			sourceKind: "filesystem",
			type: null,
			config: null,
			trustedRootId: "source-root",
			relativePath: "backups",
			status: "mounted",
		})
		.where(eq(volumesTable.organizationId, target.organizationId));

	expect((await replace(target)).status).toBe(200);
});

test("replacement rejects a volume operation on an unmounted volume and allows import after cleanup", async () => {
	const target = await seedTarget();

	await withVolumeOperation(target.organizationId, async () => {
		expect((await replace(target)).status).toBe(409);
	});

	expect((await replace(target)).status).toBe(200);
});

test("replacement rechecks active work after decrypting and preparing the payload", async () => {
	const target = await seedTarget();
	const state = await loadConfigState(target.organizationId);
	vi.mocked(cryptoUtils.sealSecret).mockImplementationOnce(async (value) => {
		seedTask(target.organizationId, "running");
		return `encv1:test:${value}`;
	});

	expect((await replace(target)).status).toBe(409);
	expect(await loadConfigState(target.organizationId)).toEqual(state);
});

test("replacement rolls back deletions, history and recovery key if inserting fails", async () => {
	const target = await seedTarget();
	const state = await loadConfigState(target.organizationId);
	const org = await loadRecoveryState(target.organizationId);
	const machineId = crypto.randomUUID();
	await db
		.insert(agentsTable)
		.values({ id: machineId, organizationId: target.organizationId, kind: "remote", name: "Connected" });
	const disconnect = vi.spyOn(agentManager, "disconnectAgent").mockReturnValue(Effect.succeed(true));
	const historyId = seedTask(target.organizationId, "failed");
	sqlite.run(
		`CREATE TEMP TRIGGER reject_config_import BEFORE INSERT ON repositories_table WHEN NEW.name = 'Fixture Primary Repository' BEGIN SELECT RAISE(ABORT, 'test insertion failure'); END`,
	);

	try {
		expect((await replace(target)).status).toBe(500);
		expect(await db.query.agentsTable.findFirst({ where: { id: machineId } })).toBeDefined();
		expect(disconnect).not.toHaveBeenCalled();
		expect(await loadConfigState(target.organizationId)).toEqual(state);
		expect(await loadRecoveryState(target.organizationId)).toEqual(org);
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
		expect((await replace(target)).status).toBe(200);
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
	const healthCheck = withLocalVolumeHost(() =>
		withContext({ organizationId: target.organizationId }, () => volumeService.checkHealth(volume.shortId)),
	);

	try {
		expect((await replace(target)).status).toBe(409);
	} finally {
		access.resolve();
		await healthCheck;
	}

	expect((await replace(target)).status).toBe(200);
});

test.each(["init", "key-add", "existing"] as const)(
	"repository creation blocks replacement throughout %s and allows it after completion",
	async (operation) => {
		const target = await seedTarget();
		const entered = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const result = { exitCode: 0, stdout: "", stderr: "", summary: "", error: "", timedOut: false };

		vi.spyOn(nodeRuntime, "safeExec").mockImplementation(async ({ args }) => {
			if ((operation === "init" && args?.[0] === "init") || (operation === "key-add" && args?.[0] === "key")) {
				entered.resolve();
				await finish.promise;
			}
			return result;
		});
		vi.spyOn(nodeRuntime, "safeSpawn").mockImplementation(async ({ onStdout }: nodeRuntime.SafeSpawnParams) => {
			entered.resolve();
			await finish.promise;
			onStdout?.("[]");
			return result;
		});

		const creating = withContext({ organizationId: target.organizationId }, () =>
			repositoriesService.createRepository("New repository", {
				backend: "local",
				path: "/tmp/config-replace-repository",
				isExistingRepository: operation === "existing",
			}),
		);
		await entered.promise;
		const state = await loadConfigState(target.organizationId);
		const org = await loadRecoveryState(target.organizationId);

		try {
			expect((await replace(target)).status).toBe(409);
			expect(await loadConfigState(target.organizationId)).toEqual(state);
			expect(await loadRecoveryState(target.organizationId)).toEqual(org);
		} finally {
			finish.resolve();
			await creating;
		}

		expect((await replace(target)).status).toBe(200);
	},
);

test.each(["success", "failure", "abort"] as const)(
	"repository deletion waits for dev command %s and key cleanup while replacement remains blocked",
	async (outcome) => {
		const target = await seedTarget();
		const repository = await db.query.repositoriesTable.findFirst({
			where: { organizationId: target.organizationId },
		});
		if (!repository) throw new Error("Missing repository");

		const entered = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const cleaning = Promise.withResolvers<void>();
		const cleaned = Promise.withResolvers<void>();
		const controller = new AbortController();
		const originalRm = fsRuntime.rm;
		vi.spyOn(fsRuntime, "rm").mockImplementation(async (...args) => {
			if (String(args[0]).includes("zerobyte-restic-")) {
				cleaning.resolve();
				await cleaned.promise;
			}
			return originalRm(...args);
		});
		vi.spyOn(nodeRuntime, "safeSpawn").mockImplementation(async ({ signal }) => {
			entered.resolve();
			await finish.promise;
			if (outcome === "abort") {
				expect(signal).toBe(controller.signal);
				signal?.throwIfAborted();
			}
			if (outcome === "failure") throw new Error("spawn failed");
			return { exitCode: 0, summary: "", error: "", stderr: "" };
		});

		const command = withContext({ organizationId: target.organizationId }, () =>
			repositoriesService.execResticCommand(
				repository.shortId,
				"check",
				[],
				() => {},
				() => {},
				controller.signal,
			),
		).then(
			() => ({ error: null }),
			(error: unknown) => ({ error }),
		);
		await entered.promise;
		const state = await loadConfigState(target.organizationId);
		const org = await loadRecoveryState(target.organizationId);
		const deletion = withContext({ organizationId: target.organizationId }, () =>
			repositoriesService.deleteRepository(repository.shortId),
		);

		try {
			await vi.waitFor(async () => {
				expect(
					await db.query.repositoryLockWaitersTable.findFirst({ where: { repositoryId: repository.id } }),
				).toBeDefined();
			});
			expect((await replace(target)).status).toBe(409);
			expect(await loadConfigState(target.organizationId)).toEqual(state);
			expect(await loadRecoveryState(target.organizationId)).toEqual(org);
			if (outcome === "abort") controller.abort();
			finish.resolve();
			await cleaning.promise;
			expect((await replace(target)).status).toBe(409);
			expect(await db.query.repositoriesTable.findFirst({ where: { id: repository.id } })).toBeDefined();
		} finally {
			finish.resolve();
			cleaned.resolve();
			await command;
			await deletion;
		}

		expect((await command).error === null).toBe(outcome === "success");
		expect(await db.query.repositoriesTable.findFirst({ where: { id: repository.id } })).toBeUndefined();
		expect(
			await db.query.repositoryLocksTable.findFirst({ where: { repositoryId: repository.id } }),
		).toBeUndefined();
		expect(
			await db.query.repositoryLockWaitersTable.findFirst({ where: { repositoryId: repository.id } }),
		).toBeUndefined();
		expect((await replace(target)).status).toBe(200);
	},
);

test("failed repository deletion preserves the configuration and releases its lease", async () => {
	const target = await seedTarget();
	const repository = await db.query.repositoriesTable.findFirst({ where: { organizationId: target.organizationId } });
	if (!repository) throw new Error("Missing repository");

	const state = await loadConfigState(target.organizationId);
	sqlite.run(
		"CREATE TEMP TRIGGER reject_repository_deletion BEFORE DELETE ON repositories_table BEGIN SELECT RAISE(ABORT, 'test deletion failure'); END",
	);

	try {
		await expect(
			withContext({ organizationId: target.organizationId }, () =>
				repositoriesService.deleteRepository(repository.shortId),
			),
		).rejects.toMatchObject({ cause: { message: "test deletion failure" } });
	} finally {
		sqlite.run("DROP TRIGGER reject_repository_deletion");
	}

	expect(await loadConfigState(target.organizationId)).toEqual(state);
	expect(await db.query.repositoryLocksTable.findFirst({ where: { repositoryId: repository.id } })).toBeUndefined();
	expect((await replace(target)).status).toBe(200);
});

test.each([
	["unlockRepository", "acquireExclusive", "unlock"],
	["refreshSnapshots", "acquireShared", "snapshots"],
	["refreshRepositoryStats", "acquireShared", "stats"],
] as const)("%s rejects a repository replaced before lock acquisition", async (operation, acquire, method) => {
	const target = await seedTarget();
	const repository = await db.query.repositoriesTable.findFirst({ where: { organizationId: target.organizationId } });
	if (!repository) throw new Error("Missing repository");

	const run = vi.spyOn(restic, method);
	const original = repoMutex[acquire].bind(repoMutex);
	vi.spyOn(repoMutex, acquire).mockImplementationOnce(async (...args) => {
		expect((await replace(target)).status).toBe(200);
		return original(...args);
	});

	await expect(
		withContext({ organizationId: target.organizationId }, () =>
			repositoriesService[operation](repository.shortId),
		),
	).rejects.toMatchObject({ statusCode: 404 });

	expect(run).not.toHaveBeenCalled();
	expect(await db.query.repositoryLocksTable.findFirst({ where: { repositoryId: repository.id } })).toBeUndefined();
});

test("repository deletion rechecks identity if replacement wins before lease acquisition", async () => {
	const target = await seedTarget();
	const repository = await db.query.repositoriesTable.findFirst({ where: { organizationId: target.organizationId } });
	if (!repository) throw new Error("Missing repository");

	const acquireExclusive = repoMutex.acquireExclusive.bind(repoMutex);
	vi.spyOn(repoMutex, "acquireExclusive").mockImplementationOnce(async (...args) => {
		expect((await replace(target)).status).toBe(200);
		return acquireExclusive(...args);
	});

	await expect(
		withContext({ organizationId: target.organizationId }, () =>
			repositoriesService.deleteRepository(repository.shortId),
		),
	).rejects.toThrow("Repository not found");

	expect(
		await db.query.repositoriesTable.findMany({ where: { organizationId: target.organizationId } }),
	).toHaveLength(2);
	expect(await db.query.repositoryLocksTable.findFirst({ where: { repositoryId: repository.id } })).toBeUndefined();
	expect((await replace(target)).status).toBe(200);
});

test("failed unmount preserves configuration and recovery key until unmount succeeds", async () => {
	const target = await seedTarget();
	await db
		.update(volumesTable)
		.set({
			type: "nfs",
			config: { backend: "nfs", server: "nas", exportPath: "/data", version: "4", port: 2049, readOnly: false },
			status: "mounted",
		})
		.where(eq(volumesTable.organizationId, target.organizationId));
	const volume = await db.query.volumesTable.findFirst({ where: { organizationId: target.organizationId } });
	if (!volume) throw new Error("Missing volume");

	const mountPath = getVolumePath(volume);
	const originalReadFile = fs.readFile;
	vi.spyOn(os, "platform").mockReturnValue("linux");
	vi.spyOn(fs, "readFile").mockImplementation((...args) =>
		args[0] === "/proc/self/mountinfo"
			? Promise.resolve(`36 25 0:32 / ${mountPath} rw - nfs nas:/data rw`)
			: originalReadFile(...args),
	);
	vi.spyOn(fs, "rmdir").mockResolvedValue();
	const unmount = vi.spyOn(nodeRuntime, "safeExec").mockResolvedValue({
		exitCode: 1,
		stdout: "",
		stderr: "device busy",
		timedOut: false,
	});

	const unmountVolume = () =>
		withLocalVolumeHost(() =>
			withContext({ organizationId: target.organizationId }, () => volumeService.unmountVolume(volume.shortId)),
		);

	await expect(unmountVolume()).resolves.toMatchObject({ status: "error" });
	const state = await loadConfigState(target.organizationId);
	const org = await loadRecoveryState(target.organizationId);
	const response = await replace(target);

	expect(response.status).toBe(409);
	expect((await response.json()).message).toContain("Retry unmounting");
	expect(await loadConfigState(target.organizationId)).toEqual(state);
	expect(await loadRecoveryState(target.organizationId)).toEqual(org);

	unmount.mockResolvedValue({ exitCode: 0, stdout: "", stderr: "", timedOut: false });
	await expect(unmountVolume()).resolves.toMatchObject({ status: "unmounted" });
	expect((await replace(target)).status).toBe(200);
});

test.each(["missing", "mismatched"] as const)(
	"replacement rejects a %s confirmed organization before decoding",
	async (identity) => {
		const target = await seedTarget();
		const foreign = await seedTarget();
		const targetState = await loadConfigState(target.organizationId);
		const foreignState = await loadConfigState(foreign.organizationId);
		const organizations = await db.query.organization.findMany();

		const response = await requestConfigImport(
			target.headers,
			"invalid encrypted file",
			fixturePassphrase,
			true,
			identity === "missing" ? undefined : foreign.organizationId,
		);

		expect(response.status).toBe(409);
		expect((await response.json()).message).toContain("confirm the target organization");
		expect(await loadConfigState(target.organizationId)).toEqual(targetState);
		expect(await loadConfigState(foreign.organizationId)).toEqual(foreignState);
		expect(await db.query.organization.findMany()).toEqual(organizations);
	},
);

test("repository creation cannot initialize an orphan after replacement wins before lease acquisition", async () => {
	const target = await seedTarget();
	const originalLocks = await db.query.repositoryLocksTable.findMany();
	const acquireExclusive = repoMutex.acquireExclusive.bind(repoMutex);
	// Delay only the acquisition boundary to make the competing replacement deterministic.
	vi.spyOn(repoMutex, "acquireExclusive").mockImplementationOnce(async (...args) => {
		expect((await replace(target)).status).toBe(200);
		return acquireExclusive(...args);
	});
	const execute = vi.spyOn(nodeRuntime, "safeExec");
	const spawn = vi.spyOn(nodeRuntime, "safeSpawn");

	await expect(
		withContext({ organizationId: target.organizationId }, () =>
			repositoriesService.createRepository("Orphan repository", { backend: "local", path: "/tmp/orphan" }),
		),
	).rejects.toThrow("Repository not found");

	expect(execute).not.toHaveBeenCalled();
	expect(spawn).not.toHaveBeenCalled();
	expect(await db.query.repositoryLocksTable.findMany()).toEqual(originalLocks);
	expect((await replace(target)).status).toBe(200);
});

test("failed repository initialization releases its lease after deleting the failed configuration", async () => {
	const target = await seedTarget();
	const originalLocks = await db.query.repositoryLocksTable.findMany();
	vi.spyOn(nodeRuntime, "safeExec").mockResolvedValue({
		exitCode: 1,
		stdout: "",
		stderr: "init failed",
		timedOut: false,
	});

	await expect(
		withContext({ organizationId: target.organizationId }, () =>
			repositoriesService.createRepository("Failed repository", { backend: "local", path: "/tmp/failed" }),
		),
	).rejects.toThrow("init failed");

	expect(
		await db.query.repositoriesTable.findFirst({
			where: { name: "Failed repository", organizationId: target.organizationId },
		}),
	).toBeUndefined();
	expect(await db.query.repositoryLocksTable.findMany()).toEqual(originalLocks);
	expect((await replace(target)).status).toBe(200);
});

test("replacement rejects a held lock even after its heartbeat expires", async () => {
	const target = await seedTarget();
	const repository = await db.query.repositoriesTable.findFirst({ where: { organizationId: target.organizationId } });
	if (!repository) throw new Error("Missing repository");
	const release = await repoMutex.acquireShared(repository.id, "active read");
	try {
		db.update(repositoryLocksTable)
			.set({ expiresAt: 0 })
			.where(eq(repositoryLocksTable.repositoryId, repository.id))
			.run();
		expect((await replace(target)).status).toBe(409);
	} finally {
		release();
	}
});

test("controller rejects explicit server grants before replacement and accepts a remote-only export", async () => {
	const target = await seedTarget();
	const before = await loadConfigState(target.organizationId);
	const recovery = await loadRecoveryState(target.organizationId);
	const payload = await loadV4Payload();
	const cloud = payload.repositories.find((repo: { ref: string }) => repo.ref === "repository:s3");
	const remote = {
		...payload,
		repositories: [cloud],
		volumes: [],
		backupSchedules: [],
		backupScheduleMirrors: [],
		backupScheduleNotifications: [],
		notificationDestinations: [],
	};
	await withControllerDeployment(async () => {
		const mixed = { ...remote, repositories: [{ ...cloud, allowedMachineRefs: [null, "machine:1"] }] };
		const response = await replace(target, await encryptPayload(mixed));
		expect(response.status).toBe(400);
		expect((await response.json()).message).toMatch(
			/standard mode.*Fixture Regional S3 Repository.*remove the server grant/s,
		);
		expect(await loadConfigState(target.organizationId)).toEqual(before);
		expect(await loadRecoveryState(target.organizationId)).toEqual(recovery);

		const disjoint = {
			...remote,
			repositories: [
				{ ...cloud, allowedMachineRefs: ["machine:1"] },
				{ ...cloud, name: "Secondary", ref: "repository:2", allowedMachineRefs: ["machine:2"] },
			],
			volumes: payload.volumes.filter(({ ref }: { ref: string }) => ref === "volume:remote"),
			backupSchedules: payload.backupSchedules.filter(
				({ ref }: { ref: string }) => ref === "schedule:filesystem:0",
			),
			backupScheduleMirrors: [
				{ scheduleRef: "schedule:filesystem:0", repositoryRef: "repository:2", enabled: false },
			],
		};
		const rejected = await replace(target, await encryptPayload(disjoint));
		expect(rejected.status).toBe(400);
		expect((await rejected.json()).message).toContain("Filesystem backup 0");
		expect(await loadConfigState(target.organizationId)).toEqual(before);
		expect(await loadRecoveryState(target.organizationId)).toEqual(recovery);
		const copyOptions = {
			...disjoint,
			repositories: [
				disjoint.repositories[0],
				{ ...disjoint.repositories[1], allowedMachineRefs: ["machine:1"] },
			],
			backupSchedules: [{ ...disjoint.backupSchedules[0], customResticParams: ["--pack-size 64"] }],
		};
		const unsupported = await replace(target, await encryptPayload(copyOptions));
		expect(unsupported.status).toBe(400);
		expect((await unsupported.json()).message).toMatch(
			/Filesystem backup 0.*Secondary.*Custom Restic copy options/,
		);
		expect(await loadConfigState(target.organizationId)).toEqual(before);
		expect(await loadRecoveryState(target.organizationId)).toEqual(recovery);

		expect((await replace(target, await encryptPayload(remote))).status).toBe(200);
	});
});
