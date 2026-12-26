import { repoMutex } from "~/server/core/repository-mutex";
import { ServiceUnavailableError } from "http-errors-enhanced";
import { repositoryWithAccess } from "~/server/db/repository-access";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect, Exit, Scope } from "effect";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { db } from "~/server/db/db";
import { agentManager } from "~/server/modules/agents/agents-manager";
import { agentsService } from "~/server/modules/agents/agents.service";
import { startRepositoryInitialization } from "../../repositories/initialize-pending";
import { ExecutionPlanner, getExecutionPlanner } from "~/server/execution/planner";
import { withLocalOnlyDeployment, withControllerDeployment, bindStandardDeployment } from "~/test/helpers/deployment";
import { localOnlyPlanner } from "~/test/helpers/execution-planner";
import { createTestSession } from "~/test/helpers/auth";
import { provisionedResourcesSchema, syncProvisionedResources, syncStartupResources } from "../provisioning";
import { config } from "~/server/core/config";
import { executionCapabilities } from "~/server/execution/capabilities";
import { createDeploymentPolicy } from "~/server/execution/deployment-policy";

afterEach(() => vi.restoreAllMocks());

const startInitialization = async (path: string, waitForRepositoryAgent = vi.fn(() => Effect.succeed(false))) => {
	const provisioned = await syncStartupResources(path);
	const scope = Scope.makeUnsafe();
	onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)));
	await Effect.runPromise(
		startRepositoryInitialization({ waitForRepositoryAgent }, provisioned).pipe(
			Effect.provideService(Scope.Scope, scope),
			Effect.provideService(ExecutionPlanner, getExecutionPlanner()),
		),
	);
	return scope;
};

const createProvisioningFile = async (organizationId: string, agentId?: string) => {
	const dir = await mkdtemp(join(tmpdir(), "provision-network-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const path = join(dir, "resources.json");
	const repository = {
		organizationId,
		allowedAgentIds: agentId ? [agentId] : undefined,
		name: "Archive",
		id: "archive",
		backend: "rest",
		config: { backend: "rest", url: "https://repo.test" },
	};
	await writeFile(path, JSON.stringify({ version: agentId ? 2 : 1, repositories: [repository] }));
	return path;
};

test.each([undefined, 1])("rejects explicit access with provisioning version %s", (version) => {
	const repository = {
		id: "archive",
		organizationId: "org",
		name: "Archive",
		backend: "rest",
		config: { backend: "rest", url: "https://repo.test" },
	};
	const file = { version, repositories: [repository] };
	expect(provisionedResourcesSchema.parse(file).version).toBe(1);
	expect(() =>
		provisionedResourcesSchema.parse({ version, repositories: [{ ...repository, allowedAgentIds: ["local"] }] }),
	).toThrow("allowedAgentIds requires provisioning file version 2");
});

test("remote initialization waits for an authorized machine without blocking startup and survives an offline restart", async () => {
	const { organizationId } = await createTestSession();
	const { agent } = await agentsService.createRemoteAgent(organizationId, "Archive");
	const path = await createProvisioningFile(organizationId, agent.id);
	const dispatch = vi
		.spyOn(agentManager, "runResticCommand")
		.mockReturnValue(Effect.succeed({ success: true, error: null }));
	await syncProvisionedResources(path);
	vi.spyOn(agentManager, "findRepositoryAgent").mockImplementation((targets) => targets[0]);
	const ready = Effect.runSync(Deferred.make<boolean>());
	const waitForRepositoryAgent = vi.fn(() => Deferred.await(ready));
	await startInitialization(path, waitForRepositoryAgent);
	await vi.waitFor(() =>
		expect(waitForRepositoryAgent).toHaveBeenCalledWith(
			[{ kind: "agent", agentId: agent.id, organizationId }],
			"rest",
		),
	);
	expect(dispatch).not.toHaveBeenCalled();
	await Effect.runPromise(Deferred.succeed(ready, true));
	await vi.waitFor(async () =>
		expect((await db.query.repositoriesTable.findFirst({ where: { organizationId } }))?.status).toBe("healthy"),
	);
	expect(dispatch).toHaveBeenCalledWith(
		agent.id,
		expect.objectContaining({ organizationId, command: { name: "restic.init" } }),
	);
	expect(
		await db.query.repositoriesTable.findFirst({ ...repositoryWithAccess, where: { organizationId } }),
	).toMatchObject({
		allowedAgentIds: [agent.id],
		status: "healthy",
	});
	await startInitialization(path, waitForRepositoryAgent);
	expect(dispatch).toHaveBeenCalledOnce();
});

test("startup leaves a remote-only repository pending when its provided planner disables remote execution", async () => {
	const { organizationId } = await createTestSession();
	const { agent } = await agentsService.createRemoteAgent(organizationId, "Archive");
	const path = await createProvisioningFile(organizationId, agent.id);
	const pending = await syncStartupResources(path);
	expect(pending).toHaveLength(1);
	const waitForRepositoryAgent = vi.fn(() => Effect.succeed(false));
	const dispatch = vi.spyOn(agentManager, "runResticCommand");
	await Effect.runPromise(
		startRepositoryInitialization({ waitForRepositoryAgent }, pending).pipe(
			Effect.provideService(ExecutionPlanner, localOnlyPlanner),
			Effect.scoped,
		),
	);
	expect(waitForRepositoryAgent).not.toHaveBeenCalled();
	expect(dispatch).not.toHaveBeenCalled();
	expect((await db.query.repositoriesTable.findFirst({ where: { organizationId } }))?.status).toBe(
		"pendingInitialization",
	);
});

test("a remote source does not block a provisioned access removal when remote execution is disabled", async () => {
	const { organizationId } = await createTestSession();
	const { agent } = await agentsService.createRemoteAgent(organizationId, "NAS");
	const path = await createProvisioningFile(organizationId, agent.id);
	await syncProvisionedResources(path);

	const readRepository = () =>
		db.query.repositoriesTable.findFirst({ ...repositoryWithAccess, where: { organizationId } });
	expect((await readRepository())?.allowedAgentIds).toEqual([agent.id]);

	const resources = await Bun.file(path).json();
	const source = {
		id: "documents",
		name: "Documents",
		organizationId,
		sourceKind: "filesystem",
		agentId: agent.id,
		trustedRootId: "home",
		relativePath: "",
	};
	resources.repositories[0].allowedAgentIds = ["local"];
	await writeFile(path, JSON.stringify({ ...resources, volumes: [source] }));
	await withLocalOnlyDeployment(async () => {
		await syncStartupResources(path);
		expect((await readRepository())?.allowedAgentIds).toEqual(["local"]);
		const stored = await db.query.volumesTable.findFirst({ where: { organizationId } });
		expect.assert(stored);
		expect(stored).toMatchObject({ sourceKind: "filesystem", agentId: agent.id });
		expect(getExecutionPlanner().source(stored)).toMatchObject({ failure: { reason: "unsupported" } });
	});
});

test("a failed provisioning read leaves earlier pending repositories untouched", async () => {
	const { organizationId } = await createTestSession();
	const path = await createProvisioningFile(organizationId);
	await syncProvisionedResources(path);
	await writeFile(path, "{invalid");
	const dispatch = vi.spyOn(agentManager, "runResticCommand");
	await startInitialization(path);
	expect(dispatch).not.toHaveBeenCalled();
	expect(await db.query.repositoriesTable.findFirst({ where: { organizationId } })).toMatchObject({
		status: "pendingInitialization",
		lastChecked: null,
	});
});

test("a repository write failure does not skip valid volume changes", async () => {
	const { organizationId } = await createTestSession();
	const path = await createProvisioningFile(organizationId);
	await writeFile(
		path,
		JSON.stringify({
			repositories: [
				{
					id: "missing",
					organizationId: "deleted-org",
					name: "Missing",
					backend: "local",
					config: { backend: "local", path: tmpdir() },
				},
			],
			volumes: [
				{
					id: "source",
					organizationId,
					name: "Source",
					backend: "directory",
					config: { backend: "directory", path: tmpdir() },
				},
			],
		}),
	);
	await expect(syncProvisionedResources(path)).rejects.toThrow();
	expect(await db.query.volumesTable.findFirst({ where: { organizationId } })).toMatchObject({ name: "Source" });
});

test("a failed volume sync does not lose a committed repository initialization", async () => {
	const { organizationId } = await createTestSession();
	const { agent } = await agentsService.createRemoteAgent(organizationId, "Archive");
	const path = await createProvisioningFile(organizationId, agent.id);
	vi.spyOn(db.query.volumesTable, "findMany").mockImplementationOnce(() => {
		throw new Error("volume sync failed");
	});
	vi.spyOn(agentManager, "findRepositoryAgent").mockImplementation((targets) => targets[0]);
	const dispatch = vi
		.spyOn(agentManager, "runResticCommand")
		.mockReturnValue(Effect.succeed({ success: true, error: null }));
	await startInitialization(
		path,
		vi.fn(() => Effect.succeed(true)),
	);
	await vi.waitFor(async () =>
		expect((await db.query.repositoriesTable.findFirst({ where: { organizationId } }))?.status).toBe("healthy"),
	);
	expect(dispatch).toHaveBeenCalledOnce();
});

test("provisioning snapshots enrolled machines only on first creation when access is omitted", async () => {
	const { organizationId } = await createTestSession();
	const first = await agentsService.createRemoteAgent(organizationId, "First");
	await agentsService.exchangeEnrollmentToken(first.token);
	const path = await createProvisioningFile(organizationId);
	vi.spyOn(agentManager, "findRepositoryAgent").mockImplementation((targets) => targets[0]);
	vi.spyOn(agentManager, "runResticCommand").mockReturnValue(Effect.succeed({ success: true, error: null }));
	await startInitialization(path);

	const later = await agentsService.createRemoteAgent(organizationId, "Later");
	await agentsService.exchangeEnrollmentToken(later.token);
	await syncProvisionedResources(path);

	const saved = await db.query.repositoriesTable.findFirst({ ...repositoryWithAccess, where: { organizationId } });
	expect(saved?.status).toBe("healthy");
	expect(new Set(saved?.allowedAgentIds)).toEqual(new Set(["local", first.agent.id]));
});

test("provisioning rejects a machine from another organization before writing", async () => {
	const { organizationId } = await createTestSession();
	const { agent } = await agentsService.createRemoteAgent((await createTestSession()).organizationId, "Other");
	await expect(syncProvisionedResources(await createProvisioningFile(organizationId, agent.id))).rejects.toThrow(
		"Machine not found",
	);
	expect(await db.query.repositoriesTable.findFirst({ where: { organizationId } })).toBeUndefined();
});

test("revocation preserves explicit grants and unrelated syncs until provisioning releases the machine", async () => {
	const { organizationId } = await createTestSession();
	const { agent, token } = await agentsService.createRemoteAgent(organizationId, "Archive");
	await agentsService.exchangeEnrollmentToken(token);
	const path = await createProvisioningFile(organizationId);
	const repo = {
		organizationId,
		name: "Archive",
		id: "archive",
		backend: "rest",
		config: { backend: "rest", url: "https://repo.test", isExistingRepository: true },
	};
	const sync = async (name: string, allowedAgentIds?: string[]) => {
		const repositories = [
			{ ...repo, allowedAgentIds },
			{ ...repo, name, id: "other", allowedAgentIds: ["local"] },
		];
		await writeFile(path, JSON.stringify({ version: 2, repositories }));
		await syncProvisionedResources(path);
	};
	const explicit = ["local", agent.id];
	await sync("Other", explicit);
	await agentsService.revokeRemoteAgentToken(organizationId, agent.id);
	await sync("Renamed", explicit);

	expect(await db.query.repositoriesTable.findFirst({ where: { organizationId, name: "Renamed" } })).toBeDefined();
	expect(() => agentsService.deleteRemoteAgent(organizationId, agent.id)).toThrow("in provisioning");

	await sync("Renamed");
	agentsService.deleteRemoteAgent(organizationId, agent.id);
	await sync("Renamed again");
	expect(
		await db.query.repositoriesTable.findFirst({
			...repositoryWithAccess,
			where: { organizationId, name: "Archive" },
		}),
	).toMatchObject({ allowedAgentIds: ["local"] });
});

test("provisioning cannot add a revoked machine to a repository", async () => {
	const { organizationId } = await createTestSession();
	const { agent } = await agentsService.createRemoteAgent(organizationId, "Revoked");
	await agentsService.revokeRemoteAgentToken(organizationId, agent.id);
	const path = await createProvisioningFile(organizationId, agent.id);
	await expect(syncProvisionedResources(path)).rejects.toThrow("revoked machine");
	expect(await db.query.repositoriesTable.findFirst({ where: { organizationId } })).toBeUndefined();
});

test("a transient lookup failure releases the lock and retries without a reconnect", async () => {
	const { organizationId } = await createTestSession();
	const { agent } = await agentsService.createRemoteAgent(organizationId, "Archive");
	const path = await createProvisioningFile(organizationId, agent.id);
	vi.spyOn(agentManager, "findRepositoryAgent").mockImplementation((targets) => targets[0]);
	const dispatch = vi
		.spyOn(agentManager, "runResticCommand")
		.mockReturnValue(Effect.succeed({ success: true, error: null }));
	const ready = Effect.runSync(Deferred.make<boolean>());
	await startInitialization(
		path,
		vi.fn(() => Deferred.await(ready)),
	);
	const repository = await db.query.repositoriesTable.findFirst({ where: { organizationId } });
	if (!repository) throw new Error("Missing repository");
	const lookup = vi.spyOn(db.query.repositoriesTable, "findFirst").mockImplementationOnce(() => {
		throw new Error("database busy");
	});
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	try {
		await Effect.runPromise(Deferred.succeed(ready, true));
		await vi.advanceTimersByTimeAsync(0);
		expect(lookup).toHaveBeenCalledOnce();
		expect(repoMutex.isLocked(repository.id)).toBe(false);
		expect(dispatch).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(5001);
		expect(dispatch).toHaveBeenCalledOnce();
		expect(await db.query.repositoriesTable.findFirst({ where: { organizationId } })).toMatchObject({
			status: "healthy",
		});
	} finally {
		vi.useRealTimers();
	}
});

test("losing readiness before selection releases the lock and waits for another connection", async () => {
	const { organizationId } = await createTestSession();
	const { agent } = await agentsService.createRemoteAgent(organizationId, "Archive");
	const path = await createProvisioningFile(organizationId, agent.id);

	const reconnect = Effect.runSync(Deferred.make<boolean>());
	const waitForRepositoryAgent = vi.fn(() => Deferred.await(reconnect)).mockReturnValueOnce(Effect.succeed(true));
	vi.spyOn(agentManager, "findRepositoryAgent")
		.mockReturnValueOnce(undefined)
		.mockImplementation((targets) => targets[0]);
	const dispatch = vi
		.spyOn(agentManager, "runResticCommand")
		.mockReturnValue(Effect.succeed({ success: true, error: null }));
	await startInitialization(path, waitForRepositoryAgent);
	await vi.waitFor(() => expect(waitForRepositoryAgent).toHaveBeenCalledTimes(2));
	const repository = await db.query.repositoriesTable.findFirst({ where: { organizationId } });
	expect(repository).toMatchObject({ status: "pendingInitialization", lastChecked: null, lastError: null });
	if (!repository) throw new Error("Expected pending repository");
	expect(repoMutex.isLocked(repository.id)).toBe(false);
	expect(dispatch).not.toHaveBeenCalled();

	await Effect.runPromise(Deferred.succeed(reconnect, true));
	await vi.waitFor(async () =>
		expect((await db.query.repositoriesTable.findFirst({ where: { organizationId } }))?.status).toBe("healthy"),
	);
	expect(dispatch).toHaveBeenCalledOnce();
	await startInitialization(path, waitForRepositoryAgent);
	expect(dispatch).toHaveBeenCalledOnce();
});

test.each([
	["disconnection", Effect.fail(new ServiceUnavailableError("Machine disconnected"))],
	["invalid reply", Effect.succeed(null)],
] as const)("initialization is not replayed after dispatch on %s", async (_, response) => {
	const { organizationId } = await createTestSession();
	const { agent } = await agentsService.createRemoteAgent(organizationId, "Archive");
	const path = await createProvisioningFile(organizationId, agent.id);

	vi.spyOn(agentManager, "findRepositoryAgent").mockImplementation((targets) => targets[0]);
	const dispatch = vi.spyOn(agentManager, "runResticCommand").mockReturnValue(response);
	const waitForRepositoryAgent = vi
		.fn()
		.mockReturnValueOnce(Effect.succeed(true))
		.mockReturnValue(Effect.succeed(false));
	await startInitialization(path, waitForRepositoryAgent);
	await vi.waitFor(async () =>
		expect((await db.query.repositoriesTable.findFirst({ where: { organizationId } }))?.status).toBe("error"),
	);
	expect(dispatch).toHaveBeenCalledOnce();
	expect(waitForRepositoryAgent).toHaveBeenCalledOnce();
	expect(await db.query.repositoriesTable.findFirst({ where: { organizationId } })).toMatchObject({
		status: "error",
		lastChecked: expect.any(Number),
	});
	await startInitialization(path, waitForRepositoryAgent);
	expect(dispatch).toHaveBeenCalledOnce();
});

test("an unavailable built-in disk is not left waiting for a remote connection", async () => {
	const { organizationId } = await createTestSession();
	const path = await createProvisioningFile(organizationId);
	await writeFile(
		path,
		JSON.stringify({
			repositories: [
				{
					organizationId,
					id: "disk",
					name: "Disk",
					backend: "local",
					config: { backend: "local", path: join(tmpdir(), "archive") },
				},
			],
		}),
	);
	await withControllerDeployment(async () => {
		await expect(syncStartupResources(path)).rejects.toThrow(/Disk.*remote disk/);
		expect(await db.query.repositoriesTable.findFirst({ where: { organizationId } })).toBeUndefined();
	});
	vi.spyOn(agentManager, "findRepositoryAgent").mockReturnValue(undefined);
	await startInitialization(path);
	expect(await db.query.repositoriesTable.findFirst({ where: { organizationId } })).toMatchObject({
		status: "error",
		lastChecked: expect.any(Number),
	});
});

test("stopping during initialization releases the lock without replaying the command on restart", async () => {
	const { organizationId } = await createTestSession();
	const { agent } = await agentsService.createRemoteAgent(organizationId, "Archive");
	const path = await createProvisioningFile(organizationId, agent.id);
	vi.spyOn(agentManager, "findRepositoryAgent").mockImplementation((targets) => targets[0]);
	const interrupted = vi.fn();
	const command = vi
		.spyOn(agentManager, "runResticCommand")
		.mockReturnValue(Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(interrupted))));
	const scope = await startInitialization(
		path,
		vi.fn(() => Effect.succeed(true)),
	);
	await vi.waitFor(() => expect(command).toHaveBeenCalledOnce());
	const repository = await db.query.repositoriesTable.findFirst({ where: { organizationId } });
	if (!repository) throw new Error("Missing provisioned repository");
	expect(repoMutex.isLocked(repository.id)).toBe(true);
	await Effect.runPromise(Scope.close(scope, Exit.void));
	expect(interrupted).toHaveBeenCalledOnce();
	expect(repoMutex.isLocked(repository.id)).toBe(false);
	expect(await db.query.repositoriesTable.findFirst({ where: { organizationId } })).toMatchObject({
		status: "error",
		lastChecked: expect.any(Number),
		lastError: expect.stringContaining("interrupted"),
	});
	await startInitialization(
		path,
		vi.fn(() => Effect.succeed(true)),
	);
	expect(command).toHaveBeenCalledOnce();
});

test("controller provisioning defaults to enrolled remote machines only", async () => {
	const { organizationId } = await createTestSession();
	const { agent, token } = await agentsService.createRemoteAgent(organizationId, "NAS");
	await agentsService.exchangeEnrollmentToken(token);
	await agentsService.createRemoteAgent(organizationId, "Pending");
	const path = await createProvisioningFile(organizationId);
	await withControllerDeployment(() => syncProvisionedResources(path));
	const saved = await db.query.repositoriesTable.findFirst({ ...repositoryWithAccess, where: { organizationId } });
	expect(saved?.allowedAgentIds).toEqual([agent.id]);
});

test("an existing mixed grant waits for a remote agent in controller mode", async () => {
	const { organizationId } = await createTestSession();
	const { agent, token } = await agentsService.createRemoteAgent(organizationId, "NAS");
	await agentsService.exchangeEnrollmentToken(token);
	const path = await createProvisioningFile(organizationId);
	await syncProvisionedResources(path);
	const wait = vi.fn(() => Effect.succeed(false));
	const dispatch = vi.spyOn(agentManager, "runResticCommand");
	await withControllerDeployment(() => startInitialization(path, wait));
	await vi.waitFor(() =>
		expect(wait).toHaveBeenCalledWith([{ kind: "agent", organizationId, agentId: agent.id }], "rest"),
	);
	expect(dispatch).not.toHaveBeenCalled();
	const saved = await db.query.repositoriesTable.findFirst({ ...repositoryWithAccess, where: { organizationId } });
	expect(saved?.status).toBe("pendingInitialization");
	expect(new Set(saved?.allowedAgentIds)).toEqual(new Set(["local", agent.id]));
});

test.each(["server", "desktop"] as const)(
	"explicit provisioning can remove remote access while disabled on %s",
	async (runtime) => {
		const { organizationId } = await createTestSession();
		const { agent, token } = await agentsService.createRemoteAgent(organizationId, "NAS");
		await agentsService.exchangeEnrollmentToken(token);
		const path = await createProvisioningFile(organizationId);
		await syncProvisionedResources(path);
		const read = () => db.query.repositoriesTable.findFirst({ ...repositoryWithAccess, where: { organizationId } });
		expect((await read())?.allowedAgentIds).toContain(agent.id);

		const local = createDeploymentPolicy(
			executionCapabilities({
				...config,
				runtime,
				flags: { ...config.flags, enableRemoteAgents: false },
			}),
		);
		const localFile = await createProvisioningFile(organizationId, "local");
		await bindStandardDeployment(local)(() => syncProvisionedResources(localFile));
		expect((await read())?.allowedAgentIds).toEqual(["local"]);
		await syncProvisionedResources(path);
		expect((await read())?.allowedAgentIds).toEqual(["local"]);
	},
);

test("controller startup rolls back the entire provisioning change if a source refers to an unknown machine", async () => {
	const { organizationId } = await createTestSession();
	const { agent, token } = await agentsService.createRemoteAgent(organizationId, "NAS");
	await agentsService.exchangeEnrollmentToken(token);
	const path = await createProvisioningFile(organizationId, agent.id);
	const original = await Bun.file(path).json();
	const volumes = [
		{
			organizationId,
			id: "files",
			name: "Missing machine",
			sourceKind: "filesystem",
			agentId: "missing",
			trustedRootId: "home",
			relativePath: "",
		},
	];
	await writeFile(path, JSON.stringify({ ...original, volumes }));
	await withControllerDeployment(async () => {
		await expect(syncStartupResources(path)).rejects.toThrow("Missing machine");
	});
	expect(await db.query.volumesTable.findFirst({ where: { organizationId } })).toBeUndefined();
	expect(await db.query.repositoriesTable.findFirst({ where: { organizationId } })).toBeUndefined();
});
