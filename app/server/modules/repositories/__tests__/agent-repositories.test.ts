import { repositoryWithAccess } from "~/server/db/repository-access";
import { useBuiltinRepositoryAgent } from "~/test/helpers/repository-agent";
import waitForExpect from "wait-for-expect";
import { repoMutex } from "~/server/core/repository-mutex";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { RepositoryConfig } from "@zerobyte/core/restic";
import { REPOSITORY_BASE } from "~/server/core/constants";
import { restic } from "~/server/core/restic";
import { repositorySecrets } from "~/server/core/repository-secrets";
import { withContext } from "~/server/core/request-context";
import { db } from "~/server/db/db";
import { agentsTable, member, repositoriesTable } from "~/server/db/schema";
import { agentManager } from "~/server/modules/agents/agents-manager";
import { agentsService } from "~/server/modules/agents/agents.service";
import { generateShortId } from "~/server/utils/id";
import { createTestRepository } from "~/test/helpers/repository";
import { createTestSession } from "~/test/helpers/auth";
import { withControllerDeployment } from "~/test/helpers/deployment";
import { LOCAL_AGENT_ID } from "../../agents/constants";
import { runRepositoryConsole, snapshotDownload, withRepositoryRestic } from "../repository-restic";
import { repositoriesService } from "../repositories.service";

useBuiltinRepositoryAgent();

let session: Awaited<ReturnType<typeof createTestSession>>;

beforeAll(async () => {
	session = await createTestSession();
});

const inOrganization = <T>(callback: () => Promise<T>, organizationId = session.organizationId) =>
	withContext({ organizationId, userId: session.user.id }, callback);

const insertAgentRepository = async (agentId: string, organizationId: string) => {
	const shortId = generateShortId();
	const [repository] = await db
		.insert(repositoriesTable)
		.values({
			id: Bun.randomUUIDv7(),
			shortId,
			name: `Agent repository ${shortId}`,
			type: "local",
			agentId,
			config: { backend: "local", path: "backups", trustedRootId: "disk" },
			status: "healthy",
			organizationId,
		})
		.returning();

	return { ...repository, allowedAgentIds: [] };
};

const createMachine = async (organizationId: string, name: string) => {
	const { agent } = await agentsService.createRemoteAgent(organizationId, name);
	await db
		.update(agentsTable)
		.set({
			capabilities: {
				restore: true,
				restoreSandbox: "container",
				trustedRoots: [
					{ id: "disk", label: "Backup disk", canBackup: false, canStoreRepository: true },
					{ id: "photos", label: "Photos", canBackup: true, canRestore: true, canStoreRepository: false },
				],
			},
		})
		.where(eq(agentsTable.id, agent.id));

	return agent;
};

const localConfig: RepositoryConfig = { backend: "local", path: "/srv/backups" };
const agentConfig: RepositoryConfig = { backend: "local", path: "backups", trustedRootId: "disk" };

beforeEach(() => {
	vi.spyOn(repositorySecrets, "getOrganizationResticPassword").mockResolvedValue("encrypted-password");
	vi.spyOn(repositorySecrets, "resolveSecret").mockResolvedValue("password");
	vi.spyOn(agentManager, "isAgentReady").mockReturnValue(true);
	vi.spyOn(agentManager, "findRepositoryAgent").mockImplementation((targets) =>
		targets.find((t) => agentManager.isAgentReady(t.agentId)),
	);
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("agent-owned repositories", () => {
	test("creates a repository in a unique subdirectory of the chosen location and initializes it there", async () => {
		const machine = await createMachine(session.organizationId, "Warehouse");
		const runCommand = vi
			.spyOn(agentManager, "runResticCommand")
			.mockReturnValue(Effect.succeed({ success: true, error: null }) as never);

		const result = await inOrganization(() =>
			repositoriesService.createRepository("Warehouse repository", agentConfig, undefined, undefined, machine.id),
		);

		expect(result.repository).toMatchObject({
			agentId: machine.id,
			agentName: "Warehouse",
			type: "local",
			config: { trustedRootId: "disk", path: `backups/${result.repository.shortId}` },
		});
		expect(runCommand).toHaveBeenCalledWith(
			machine.id,
			expect.objectContaining({
				command: expect.objectContaining({ name: "restic.init" }),
				repositoryConfig: expect.objectContaining({
					trustedRootId: "disk",
					path: `backups/${result.repository.shortId}`,
				}),
			}),
		);
	});

	test("a repository directly in the location's root gets only the unique subdirectory", async () => {
		const machine = await createMachine(session.organizationId, "Root");
		vi.spyOn(agentManager, "runResticCommand").mockReturnValue(
			Effect.succeed({ success: true, error: null }) as never,
		);

		const result = await inOrganization(() =>
			repositoriesService.createRepository(
				"Root repository",
				{ ...agentConfig, path: "." },
				undefined,
				undefined,
				machine.id,
			),
		);

		expect(result.repository.config).toMatchObject({ trustedRootId: "disk", path: result.repository.shortId });
	});

	test("rejects locations that are missing, do not allow repositories, or escape their root", async () => {
		const machine = await createMachine(session.organizationId, "Picky");
		const create = (config: RepositoryConfig) =>
			inOrganization(() =>
				repositoriesService.createRepository("Picky", config, undefined, undefined, machine.id),
			);

		await expect(create(localConfig)).rejects.toThrow("Choose a location on the machine that allows repositories.");
		await expect(create({ ...agentConfig, trustedRootId: "unknown" })).rejects.toThrow("not advertised");
		await expect(create({ ...agentConfig, trustedRootId: "photos" })).rejects.toThrow(
			"This location does not allow repositories",
		);
		await expect(create({ ...agentConfig, path: "../elsewhere" })).rejects.toThrow("cannot traverse");
		await expect(create({ ...agentConfig, path: "/srv/backups" })).rejects.toThrow("must be relative");
	});

	test("repositories on this server cannot name a machine location", async () => {
		await expect(inOrganization(() => repositoriesService.createRepository("Server", agentConfig))).rejects.toThrow(
			"Repositories on this server use an absolute path, not a trusted root.",
		);
	});

	test("does not keep the repository when the machine rejects initialization", async () => {
		const machine = await createMachine(session.organizationId, "Strict");
		vi.spyOn(agentManager, "runResticCommand").mockReturnValue(
			Effect.fail(new Error('Trusted root "disk" does not allow repositories')) as never,
		);

		await expect(
			inOrganization(() =>
				repositoriesService.createRepository(
					"Rejected repository",
					agentConfig,
					undefined,
					undefined,
					machine.id,
				),
			),
		).rejects.toThrow("does not allow repositories");

		const remaining = await db.query.repositoriesTable.findMany({ where: { agentId: machine.id } });
		expect(remaining).toEqual([]);
	});

	test("keeps repositories created without a machine on this server", async () => {
		vi.spyOn(restic, "init").mockReturnValue(Effect.succeed({ success: true, error: null }) as never);

		const result = await inOrganization(() =>
			repositoriesService.createRepository("Server repository", localConfig),
		);

		expect(result.repository).toMatchObject({ agentId: "local", agentName: null });
	});

	test("rejects machines that are unknown, belong to another organization, or are revoked", async () => {
		const other = await createTestSession();
		const foreign = await createMachine(other.organizationId, "Foreign");
		const revoked = await createMachine(session.organizationId, "Revoked");
		await agentsService.revokeRemoteAgentToken(session.organizationId, revoked.id);

		await expect(
			inOrganization(() =>
				repositoriesService.createRepository("Unknown", localConfig, undefined, undefined, "missing"),
			),
		).rejects.toThrow("Machine not found");
		await expect(
			inOrganization(() =>
				repositoriesService.createRepository("Foreign", localConfig, undefined, undefined, foreign.id),
			),
		).rejects.toThrow("Machine not found");
		await expect(
			inOrganization(() =>
				repositoriesService.createRepository("Revoked", localConfig, undefined, undefined, revoked.id),
			),
		).rejects.toThrow("Machine is revoked");
	});

	const networkConfig = { backend: "rest", url: "https://rest.example.test" } as const;
	const asAdmin = <T>(callback: () => Promise<T>) =>
		withContext(
			{
				organizationId: session.organizationId,
				userId: session.user.id,
				orgRole: "admin",
				authSource: "browser-session",
			},
			callback,
		);

	const adminRequest = () => ({
		grant: {
			kind: "session" as const,
			token: session.session.token,
			userId: session.user.id,
			organizationId: session.organizationId,
			authSource: "browser-session" as const,
		},
	});

	const createNetworkAgent = async (name: string) => {
		const { agent, token } = await agentsService.createRemoteAgent(session.organizationId, name);
		await agentsService.exchangeEnrollmentToken(token);
		return agent;
	};

	test("controller creation authorizes only enrolled machines and keeps the network placement", async () => {
		const machine = await createNetworkAgent("Enrolled");
		const pending = await agentsService.createRemoteAgent(session.organizationId, "Pending enrollment");
		const dispatch = vi
			.spyOn(agentManager, "runResticCommand")
			.mockReturnValue(Effect.succeed({ success: true, error: null }));
		const { repository } = await withControllerDeployment(() =>
			asAdmin(() =>
				repositoriesService.createRepository(
					"Network",
					networkConfig,
					undefined,
					undefined,
					undefined,
					adminRequest(),
				),
			),
		);
		expect(repository.agentId).toBe(LOCAL_AGENT_ID);
		expect(repository.allowedAgentIds).toContain(machine.id);
		expect(repository.allowedAgentIds).not.toContain(LOCAL_AGENT_ID);
		expect(repository.allowedAgentIds).not.toContain(pending.agent.id);
		expect(dispatch).toHaveBeenCalledOnce();
		expect(repository.allowedAgentIds).toContain(dispatch.mock.calls[0]?.[0]);
	});

	test("selects a live authorized agent for every command, preferring the server and failing closed", async () => {
		const a = await createNetworkAgent("First");
		const b = await createNetworkAgent("Second");
		const [first, second] = a.id < b.id ? ([a, b] as const) : ([b, a] as const);
		const online = new Set([first.id, second.id, LOCAL_AGENT_ID]);
		vi.spyOn(agentManager, "isAgentReady").mockImplementation((id) => online.has(id));
		const dispatch = vi
			.spyOn(agentManager, "runResticCommand")
			.mockReturnValueOnce(Effect.succeed({ success: true, error: null }))
			.mockReturnValue(Effect.succeed([]));
		const { repository } = await asAdmin(() =>
			repositoriesService.createRepository("Network", networkConfig, undefined, undefined, undefined, {
				...adminRequest(),
				allowedAgentIds: [first.id, LOCAL_AGENT_ID, second.id],
			}),
		);
		const saved = await db.query.repositoriesTable.findFirst({
			...repositoryWithAccess,
			where: { id: repository.id },
		});
		if (!saved) throw new Error("Missing repository");
		saved.allowedAgentIds = [second.id, LOCAL_AGENT_ID, first.id];
		const browse = withRepositoryRestic(saved, (ops) => ops.snapshots());
		online.delete(LOCAL_AGENT_ID);
		await Effect.runPromise(browse);
		online.delete(first.id);
		await Effect.runPromise(browse);
		online.delete(second.id);
		online.add((await createNetworkAgent("New")).id);
		await expect(Effect.runPromise(browse)).rejects.toThrow("No authorized machine");
		expect(dispatch.mock.calls.map(([id]) => id)).toEqual([LOCAL_AGENT_ID, first.id, second.id]);
	});

	test("new enrollment does not extend existing access and stale commands cannot use removed grants", async () => {
		const first = await createNetworkAgent("Initial");
		const dispatch = vi
			.spyOn(agentManager, "runResticCommand")
			.mockReturnValue(Effect.succeed({ success: true, error: null }));
		const { repository } = await asAdmin(() =>
			repositoriesService.createRepository(
				"Network",
				networkConfig,
				undefined,
				undefined,
				undefined,
				adminRequest(),
			),
		);
		const readRepository = () =>
			db.query.repositoriesTable.findFirst({
				...repositoryWithAccess,
				where: { id: repository.id },
			});
		const original = await readRepository();
		if (!original) throw new Error("Missing repository");
		const second = await createNetworkAgent("Later");
		expect(original.allowedAgentIds).toContain(first.id);
		expect((await readRepository())?.allowedAgentIds).toEqual(original.allowedAgentIds);
		await asAdmin(() =>
			repositoriesService.updateRepository(original.shortId, { allowedAgentIds: [second.id] }, adminRequest()),
		);
		dispatch.mockClear();
		await expect(Effect.runPromise(withRepositoryRestic(original, (ops) => ops.snapshots()))).rejects.toThrow(
			"access changed",
		);
		await expect(asAdmin(() => repositoriesService.dumpSnapshot(original.shortId, "snapshot"))).rejects.toThrow(
			"without server access",
		);
		expect(dispatch).not.toHaveBeenCalled();
	});

	test("rejects a pending grant after credentials rotate without changing access", async () => {
		const machine = await createNetworkAgent("NAS");
		const repository = await createTestRepository({
			organizationId: session.organizationId,
			type: "rest",
			config: networkConfig,
		});
		const expected = { expectedUpdatedAt: repository.updatedAt, expectedAgentIds: [LOCAL_AGENT_ID] };
		await asAdmin(() =>
			repositoriesService.updateRepository(repository.shortId, {
				...expected,
				config: { ...networkConfig, username: "backup", password: "replacement" },
			}),
		);

		await expect(
			asAdmin(() =>
				repositoriesService.updateRepository(
					repository.shortId,
					{
						...expected,
						allowedAgentIds: [LOCAL_AGENT_ID, machine.id],
					},
					adminRequest(),
				),
			),
		).rejects.toThrow("The repository changed");
		const saved = await db.query.repositoriesTable.findFirst({
			...repositoryWithAccess,
			where: { id: repository.id },
		});
		expect(saved?.allowedAgentIds).toEqual([LOCAL_AGENT_ID]);
	});

	test("access-only updates preserve stored settings without normalizing them", async () => {
		const machine = await createNetworkAgent("NAS");
		const repository = await createTestRepository({
			organizationId: session.organizationId,
			type: "rest",
			config: networkConfig,
			uploadLimitValue: 12,
			autoCheckEnabled: false,
			compressionMode: null,
		});
		await asAdmin(() =>
			repositoriesService.updateRepository(
				repository.shortId,
				{
					expectedUpdatedAt: repository.updatedAt,
					allowedAgentIds: [machine.id],
				},
				adminRequest(),
			),
		);

		const saved = await db.query.repositoriesTable.findFirst({
			...repositoryWithAccess,
			where: { id: repository.id },
		});
		expect(saved).toMatchObject({ ...repository, allowedAgentIds: [machine.id], updatedAt: expect.any(Number) });
		expect(saved?.updatedAt).toBeGreaterThan(repository.updatedAt);
	});

	test("rejects new credentials if another editor changed who can receive them", async () => {
		const machine = await createNetworkAgent("NAS");
		const repository = await createTestRepository({
			organizationId: session.organizationId,
			type: "rest",
			config: networkConfig,
			allowedAgentIds: [LOCAL_AGENT_ID, machine.id],
		});

		await expect(
			asAdmin(() =>
				repositoriesService.updateRepository(repository.shortId, {
					expectedAgentIds: [LOCAL_AGENT_ID],
					config: { ...networkConfig, username: "backup", password: "replacement" },
				}),
			),
		).rejects.toThrow("Repository access changed");
	});

	test("rechecks the administrator role before granting a remote machine access on creation", async () => {
		const machine = await createNetworkAgent("NAS");
		const request = { ...adminRequest(), allowedAgentIds: [machine.id] };
		vi.spyOn(agentManager, "isAgentReady").mockReturnValue(true);
		const dispatch = vi.spyOn(agentManager, "runResticCommand");
		const membership = eq(member.userId, session.user.id);
		await db.update(member).set({ role: "member" }).where(membership);
		try {
			await expect(
				asAdmin(() =>
					repositoriesService.createRepository(
						"Demoted",
						networkConfig,
						undefined,
						undefined,
						undefined,
						request,
					),
				),
			).rejects.toThrow("Forbidden");
			expect(
				await db.query.repositoriesTable.findFirst({
					where: { organizationId: session.organizationId, name: "Demoted" },
				}),
			).toBeUndefined();
			expect(dispatch).not.toHaveBeenCalled();
		} finally {
			await db.update(member).set({ role: "owner" }).where(membership);
		}
	});

	test("rejects unauthorized, empty, foreign, duplicate and revoked grants before dispatch", async () => {
		const dispatch = vi.spyOn(agentManager, "runResticCommand");
		const create = (ids: string[]) =>
			repositoriesService.createRepository("Network", networkConfig, undefined, undefined, undefined, {
				...adminRequest(),
				allowedAgentIds: ids,
			});
		const foreign = await createMachine((await createTestSession()).organizationId, "Other");
		const machine = await createNetworkAgent("First");
		await expect(inOrganization(() => create([machine.id]))).rejects.toThrow("cannot change");
		await expect(asAdmin(() => create([foreign.id]))).rejects.toThrow("Machine not found");
		await expect(asAdmin(() => create([]))).rejects.toThrow("at least one");
		await expect(asAdmin(() => create([machine.id, machine.id]))).rejects.toThrow("Duplicate");
		await agentsService.revokeRemoteAgentToken(session.organizationId, machine.id);
		await expect(asAdmin(() => create([machine.id]))).rejects.toThrow("revoked");
		const disk = await createTestRepository({ organizationId: session.organizationId });
		await expect(
			asAdmin(() =>
				repositoriesService.updateRepository(disk.shortId, { allowedAgentIds: ["local"] }, adminRequest()),
			),
		).rejects.toThrow("Only network");
		expect(dispatch).not.toHaveBeenCalled();
	});

	test("a mirror copy uses only the intersection and rechecks both grants", async () => {
		const first = await createNetworkAgent("Primary");
		const both = await createNetworkAgent("Both");
		const common = { organizationId: session.organizationId, type: "rest" as const, config: networkConfig };
		const primary = await createTestRepository({ ...common, allowedAgentIds: ["local", first.id, both.id] });
		const mirror = await createTestRepository({ ...common, allowedAgentIds: [both.id] });
		const dispatch = vi.spyOn(agentManager, "runResticCommand").mockReturnValue(Effect.succeed({ success: true }));
		const copy = withRepositoryRestic(primary, (ops) => ops.copy(mirror, { tag: "job" }));
		await Effect.runPromise(copy);
		expect(dispatch).toHaveBeenCalledWith(
			both.id,
			expect.objectContaining({ command: expect.objectContaining({ name: "restic.copy" }) }),
		);
		await asAdmin(() =>
			repositoriesService.updateRepository(mirror.shortId, { allowedAgentIds: [first.id] }, adminRequest()),
		);
		await expect(Effect.runPromise(copy)).rejects.toThrow("access changed");
		expect(dispatch).toHaveBeenCalledTimes(1);
	});

	test("refuses to create a repository on a machine that is offline", async () => {
		const machine = await createMachine(session.organizationId, "Sleepy");
		vi.spyOn(agentManager, "isAgentReady").mockReturnValue(false);

		await expect(
			inOrganization(() =>
				repositoriesService.createRepository(
					"Sleepy repository",
					agentConfig,
					undefined,
					undefined,
					machine.id,
				),
			),
		).rejects.toThrow("offline");
	});

	test("dump and dev-panel restic commands are not available for repositories on another machine", async () => {
		const machine = await createMachine(session.organizationId, "Lab");
		const repository = await insertAgentRepository(machine.id, session.organizationId);

		await expect(
			inOrganization(() => repositoriesService.dumpSnapshot(repository.shortId, "snapshot-1")),
		).rejects.toThrow("not available for repositories stored on another machine");

		const acquireExclusive = vi.spyOn(repoMutex, "acquireExclusive");
		await expect(
			inOrganization(() =>
				repositoriesService.execResticCommand(
					repository.shortId,
					"stats",
					undefined,
					() => {},
					() => {},
				),
			),
		).rejects.toThrow("not available for repositories stored on another machine");
		expect(acquireExclusive).not.toHaveBeenCalled();
	});

	test("a queued console command checks the repository location after acquiring the lock", async () => {
		const machine = await createMachine(session.organizationId, "Archive");
		const repository = await createTestRepository({ organizationId: session.organizationId, config: localConfig });
		const release = await repoMutex.acquireExclusive(repository.id, "update");
		const command = inOrganization(() =>
			repositoriesService.execResticCommand(repository.shortId, "stats", undefined, vi.fn(), vi.fn()),
		);

		try {
			await waitForExpect(async () => {
				const waiter = await db.query.repositoryLockWaitersTable.findFirst({
					where: { repositoryId: repository.id },
				});
				expect(waiter).toBeDefined();
			});
			await db
				.update(repositoriesTable)
				.set({ agentId: machine.id, config: agentConfig })
				.where(eq(repositoriesTable.id, repository.id));
		} finally {
			release();
		}

		await expect(command).rejects.toThrow("not available for repositories stored on another machine");
	});

	test("checks a remote disk, forwards cancellation and rejects local operations", async () => {
		const machine = await createMachine(session.organizationId, "Archive");
		const repository = await insertAgentRepository(machine.id, session.organizationId);
		await withControllerDeployment(async () => {
			const controller = new AbortController();
			const result = { success: false, hasErrors: true, output: "check failed", error: "corrupt pack" };
			const dispatch = vi.spyOn(agentManager, "runResticCommand").mockReturnValue(Effect.succeed(result));

			const check = withRepositoryRestic(repository, (ops) => ops.check(controller.signal));
			await expect(Effect.runPromise(check)).resolves.toEqual(result);
			expect(dispatch).toHaveBeenCalledWith(
				machine.id,
				expect.objectContaining({
					organizationId: session.organizationId,
					command: { name: "restic.check" },
					signal: controller.signal,
				}),
			);

			const disk = { ...repository, agentId: LOCAL_AGENT_ID, config: localConfig };
			const mirror = {
				...disk,
				id: "network-mirror",
				allowedAgentIds: [LOCAL_AGENT_ID],
				type: "rest" as const,
				config: { backend: "rest" as const, url: "https://archive.test" },
			};
			await expect(
				Effect.runPromise(withRepositoryRestic(repository, (ops) => ops.copy(mirror, { tag: "job" }))),
			).rejects.toThrow("built-in agent is unavailable");
			await expect(Effect.runPromise(withRepositoryRestic(disk, (ops) => ops.init()))).rejects.toThrow(
				"built-in agent is unavailable",
			);
			expect(() => snapshotDownload(disk)).toThrow("built-in agent is unavailable");
			await expect(
				Effect.runPromise(
					runRepositoryConsole(disk, {
						command: "stats",
						onStdout: vi.fn(),
						onStderr: vi.fn(),
					}),
				),
			).rejects.toThrow("built-in agent is unavailable");
			expect(dispatch).toHaveBeenCalledOnce();
		});
	});

	test.each([
		{ success: true },
		{ success: false, hasErrors: false, output: "", error: "failed" },
		{ success: true, hasErrors: true, output: "corrupt pack", error: null },
	])("rejects inconsistent agent health without overwriting prior status (%j)", async (response) => {
		const machine = await createMachine(session.organizationId, "Offline archive");
		const repository = await insertAgentRepository(machine.id, session.organizationId);
		await db
			.update(repositoriesTable)
			.set({ status: "error", lastError: "previous error" })
			.where(eq(repositoriesTable.id, repository.id));
		vi.spyOn(agentManager, "runResticCommand").mockReturnValue(Effect.succeed(response));

		await expect(inOrganization(() => repositoriesService.checkHealth(repository.shortId))).rejects.toThrow(
			"Invalid machine response for restic.check",
		);
		expect(await db.query.repositoriesTable.findFirst({ where: { id: repository.id } })).toMatchObject({
			status: "error",
			lastError: "previous error",
		});
	});

	test("rejects malformed agent results before presenting snapshot data", async () => {
		const machine = await createMachine(session.organizationId, "Disk");
		const repository = await insertAgentRepository(machine.id, session.organizationId);
		vi.spyOn(agentManager, "runResticCommand").mockReturnValue(Effect.succeed([{ id: "incomplete" }]));
		await expect(inOrganization(() => repositoriesService.listSnapshots(repository.shortId))).rejects.toThrow(
			"Invalid machine response",
		);
	});
	test("restores run on the machine that stores the repository", async () => {
		const machine = await createMachine(session.organizationId, "Studio");
		const repository = await insertAgentRepository(machine.id, session.organizationId);
		const snapshot = {
			id: "snapshot-1",
			short_id: "snapshot-1",
			time: new Date().toISOString(),
			paths: ["/srv/photos"],
			hostname: "studio",
		};

		vi.spyOn(agentManager, "runResticCommand").mockImplementation(((
			_agentId: string,
			request: { command: { name: string } },
		) =>
			Effect.succeed(
				request.command.name === "restic.snapshots" ? [snapshot] : { success: true, error: null },
			)) as never);
		const details = await inOrganization(() =>
			repositoriesService.getSnapshotDetailsWithRestorePlan(repository.shortId, "snapshot-1"),
		);
		expect(details.restore.sourceMachine).toMatchObject({
			status: "available",
			originalLocationUnavailableReason: expect.stringContaining("approved folder"),
		});
		const startRestore = vi
			.spyOn(agentManager, "startRestore")
			.mockResolvedValue({ status: "started", result: new Promise(() => {}) });

		await expect(
			inOrganization(() =>
				repositoriesService.restoreSnapshot(repository.shortId, "snapshot-1", { targetPath: REPOSITORY_BASE }),
			),
		).rejects.toThrow("machine that stores it");
		await expect(
			inOrganization(() =>
				repositoriesService.restoreSnapshot(repository.shortId, "snapshot-1", { targetAgentId: machine.id }),
			),
		).rejects.toThrow("approved folder");
		expect(startRestore).not.toHaveBeenCalled();
		const restore = await inOrganization(() =>
			repositoriesService.restoreSnapshot(repository.shortId, "snapshot-1", {
				targetAgentId: machine.id,
				targetFolder: { rootId: "photos", relativePath: "recovered" },
			}),
		);
		expect(restore).toEqual({ restoreId: expect.any(String), status: "started" });
		await vi.waitFor(() =>
			expect(startRestore).toHaveBeenCalledWith(
				machine.id,
				expect.objectContaining({
					payload: expect.objectContaining({
						repositoryId: repository.shortId,
						target: "recovered",
						targetRootId: "photos",
					}),
				}),
			),
		);
	});
});
