import { DeploymentPolicy } from "~/server/execution/deployment-policy";
import { bindApplicationContext } from "~/server/runtime/application-context";
import { withLocalOnlyDeployment } from "~/test/helpers/deployment";
import { localOnlyPolicy } from "~/test/helpers/execution-planner";
import { createTestBackupScheduleMirror } from "~/test/helpers/backup-mirror";
import waitForExpect from "wait-for-expect";
import { taskStore } from "../../tasks/tasks.store";
import { commands } from "../commands";
import { startPostBackupMirrorSyncs } from "../helpers/backup-lifecycle";
import { agentsTable } from "~/server/db/schema";
import { replaceRepositoryAccess } from "~/server/db/repository-access";
import { db, sqlite } from "~/server/db/db";
import { Context, Effect } from "effect";
import { repositorySecrets } from "~/server/core/repository-secrets";
import { agentManager } from "../../agents/agents-manager";
import { withRepositoryRestic } from "../../repositories/repository-restic";
import type { RepositoryConfig } from "@zerobyte/core/restic";
import { expect, test, vi } from "vitest";
import { backupsService } from "../backups.service";
import { withContext } from "~/server/core/request-context";
import * as backendCompatibility from "~/server/utils/backend-compatibility";
import { cryptoUtils } from "~/server/utils/crypto";
import { createTestBackupSchedule } from "~/test/helpers/backup";
import { ensureTestOrganization, TEST_ORG_ID } from "~/test/helpers/organization";
import { createTestRepository } from "~/test/helpers/repository";
import { createTestVolume } from "~/test/helpers/volume";
import { withControllerDeployment } from "~/test/helpers/deployment";

vi.unmock("~/server/utils/crypto");

test("disabled schedules and mirrors retain remote placements without allowing activation", async () => {
	const volume = await createTestVolume({
		agentId: "nas",
		sourceKind: "filesystem",
		type: null,
		trustedRootId: "files",
		relativePath: "",
		config: null,
	});
	const disk = await agentDisk();
	const cloud = await createTestRepository({
		type: "rest",
		config: { backend: "rest", url: "https://archive.test" },
		allowedAgentIds: ["nas"],
	});
	const other = await createTestRepository();
	const withPolicy = bindApplicationContext(Context.make(DeploymentPolicy, localOnlyPolicy));
	await withPolicy(() =>
		withContext({ organizationId: TEST_ORG_ID }, async () => {
			const input = {
				name: "Remote",
				repositoryId: disk.id,
				cronExpression: "0 1 * * *",
				enabled: false,
				retryDelay: 0,
				maxRetries: 0,
			};
			const schedule = await backupsService.createSchedule({ ...input, volumeId: volume.id });
			const edited = await backupsService.updateSchedule(schedule.id, {
				...input,
				name: "Edited",
				enabled: undefined,
			});
			expect(edited.enabled).toBe(false);
			await expect(
				backupsService.updateSchedule(schedule.id, { ...input, repositoryId: other.id }),
			).rejects.toThrow("Local repositories are only available");
			await expect(backupsService.setScheduleEnabled(schedule.id, true)).rejects.toThrow(
				"Remote agents are disabled",
			);
			await expect(backupsService.updateSchedule(schedule.id, { ...input, enabled: true })).rejects.toThrow(
				"Remote agents are disabled",
			);
			const saveMirror = (enabled: boolean, repositoryId = cloud.id) =>
				backupsService.updateMirrors(schedule.id, { mirrors: [{ repositoryId, enabled }] });
			await saveMirror(false);
			await expect(saveMirror(true)).rejects.toThrow("Remote agents are disabled");
			await expect(saveMirror(false, other.id)).rejects.toThrow("Cannot mirror");
			expect(await backupsService.getMirrors(schedule.id)).toMatchObject([{ enabled: false }]);
		}),
	);
});

const setupMachineChange = async () => {
	const volume = await createTestVolume({
		agentId: "nas",
		sourceKind: "filesystem",
		type: null,
		trustedRootId: "files",
		relativePath: "",
		config: null,
	});
	const primary = await createTestRepository({
		type: "rest",
		config: { backend: "rest", url: "https://archive.test" },
	});
	const mirror = await createTestRepository();
	const disk = await agentDisk();
	const schedule = await createTestBackupSchedule({ volumeId: volume.id, repositoryId: primary.id });
	const changePrimary = () =>
		backupsService.updateSchedule(schedule.id, {
			repositoryId: disk.shortId,
			cronExpression: schedule.cronExpression,
			enabled: true,
			retryDelay: 0,
			maxRetries: 0,
		});
	const addMirror = () =>
		backupsService.updateMirrors(schedule.shortId, {
			mirrors: [{ repositoryId: mirror.shortId, enabled: true }],
		});
	return { schedule, changePrimary, addMirror };
};

test("requires removing existing mirrors before switching to an agent repository", async () => {
	const { schedule, changePrimary, addMirror } = await setupMachineChange();
	await withContext({ organizationId: TEST_ORG_ID }, async () => {
		await addMirror();
		await expect(changePrimary()).rejects.toThrow("Remove the mirrors");
		await backupsService.updateMirrors(schedule.shortId, { mirrors: [] });
		await changePrimary();
	});
});

test("rejects a mirror if the primary changed during validation", async ({ onTestFinished }) => {
	const { schedule, changePrimary, addMirror } = await setupMachineChange();
	const check = vi.spyOn(backendCompatibility, "getMirrorIncompatibility").mockImplementationOnce(async () => {
		await changePrimary();
		return null;
	});
	onTestFinished(() => check.mockRestore());

	await withContext({ organizationId: TEST_ORG_ID }, async () => {
		await expect(addMirror()).rejects.toThrow("primary repository changed");
		expect(await backupsService.getMirrors(schedule.id)).toEqual([]);
	});
});

test("rejects duplicate mirrors identified by full and short IDs without replacing the original list", async () => {
	const { schedule, addMirror } = await setupMachineChange();
	const next = await createTestRepository();
	await withContext({ organizationId: TEST_ORG_ID }, async () => {
		const original = await addMirror();
		await expect(
			backupsService.updateMirrors(schedule.id, {
				mirrors: [
					{ repositoryId: next.id, enabled: true },
					{ repositoryId: next.shortId, enabled: true },
				],
			}),
		).rejects.toThrow("Duplicate mirror repository");
		expect(await backupsService.getMirrors(schedule.id)).toEqual(original);
	});
});

test("lists and saves compatible SFTP mirrors and consistently explains rejected SSH settings", async () => {
	const config: RepositoryConfig = {
		backend: "sftp",
		host: "source.example.com",
		user: "backup",
		path: "/source",
		privateKey: await cryptoUtils.sealSecret("private-key"),
		port: 22,
		skipHostKeyCheck: false,
		allowLegacySshRsa: false,
	};
	const source = await createTestRepository({ type: "sftp", config });
	const mirror = await createTestRepository({
		type: "sftp",
		config: {
			...config,
			host: "mirror.example.com",
			user: "mirror",
			path: "/mirror",
			privateKey: await cryptoUtils.sealSecret("private-key\n"),
		},
	});
	const incompatible = await createTestRepository({
		type: "sftp",
		config: { ...config, skipHostKeyCheck: true },
	});
	const schedule = await createTestBackupSchedule({ repositoryId: source.id });

	await withContext({ organizationId: TEST_ORG_ID }, async () => {
		const compatibility = await backupsService.getMirrorCompatibility(schedule.shortId);
		const rejected = compatibility.find((result) => result.repositoryId === incompatible.shortId);

		expect(compatibility).toContainEqual({ repositoryId: mirror.shortId, compatible: true, reason: null });
		expect(rejected).toMatchObject({
			compatible: false,
			reason: expect.stringMatching(/private keys and SSH settings/),
		});

		const mirrors = await backupsService.updateMirrors(schedule.shortId, {
			mirrors: [{ repositoryId: mirror.shortId, enabled: true }],
		});

		expect(mirrors).toMatchObject([{ repositoryId: mirror.shortId, enabled: true }]);
		await expect(
			backupsService.updateMirrors(schedule.shortId, {
				mirrors: [{ repositoryId: incompatible.shortId, enabled: true }],
			}),
		).rejects.toThrow(rejected!.reason!);
		expect(await backupsService.getMirrors(schedule.shortId)).toMatchObject([{ repositoryId: mirror.shortId }]);
	});
});

const registerNas = async () => {
	await ensureTestOrganization();

	await db
		.insert(agentsTable)
		.values({ id: "nas", kind: "remote", name: "NAS", organizationId: TEST_ORG_ID })
		.onConflictDoNothing();
};

const agentDisk = async () => {
	await registerNas();
	return createTestRepository({
		agentId: "nas",
		config: { backend: "local", trustedRootId: "disk", path: "snapshots" },
	});
};

test.each(["toggle", "edit"])(
	"schedule activation via %s checks enabled mirrors against the current deployment",
	async (via) => {
		await registerNas();
		const primary = await createTestRepository({
			type: "rest",
			config: { backend: "rest", url: "https://source.test" },
			allowedAgentIds: ["local", "nas"],
		});
		const mirror = await createTestRepository({
			type: "rest",
			name: "Remote copy",
			config: { backend: "rest", url: "https://mirror.test" },
			allowedAgentIds: ["nas"],
		});
		const schedule = await createTestBackupSchedule({ repositoryId: primary.id, enabled: false });
		await createTestBackupScheduleMirror(schedule.id, mirror.id);

		await withLocalOnlyDeployment(() =>
			withContext({ organizationId: TEST_ORG_ID }, async () => {
				const activate = () =>
					via === "toggle"
						? backupsService.setScheduleEnabled(schedule.id, true)
						: backupsService.updateSchedule(schedule.id, {
								enabled: true,
								repositoryId: primary.id,
								cronExpression: schedule.cronExpression,
								maxRetries: schedule.maxRetries,
								retryDelay: schedule.retryDelay,
							});
				const read = () => db.query.backupSchedulesTable.findFirst({ where: { id: schedule.id } });
				await expect(activate()).rejects.toThrow(/Remote copy.*Remote agents are disabled/);
				expect(await read()).toMatchObject({ enabled: false, timingRevision: schedule.timingRevision });

				await backupsService.updateMirrors(schedule.id, {
					mirrors: [{ repositoryId: mirror.id, enabled: false }],
				});
				await activate();
				expect(await read()).toMatchObject({ enabled: true });
			}),
		);
	},
);

test("manual sync requires an online machine with access to both repositories", async ({ onTestFinished }) => {
	await registerNas();
	const mirror = await createTestRepository({
		type: "rest",
		allowedAgentIds: ["nas"],
		config: { backend: "rest", url: "https://mirror.test" },
	});
	const source = await createTestRepository({
		type: "rest",
		allowedAgentIds: ["local", "nas"],
		config: { backend: "rest", url: "https://source.test" },
	});
	const volume = await createTestVolume();
	const schedule = await createTestBackupSchedule({ volumeId: volume.id, repositoryId: source.id });
	const ready = vi
		.spyOn(agentManager, "findRepositoryAgent")
		.mockImplementation((targets) => targets.find((target) => target.agentId === "local"));
	onTestFinished(() => ready.mockRestore());

	await withContext({ organizationId: TEST_ORG_ID }, async () => {
		await backupsService.updateMirrors(schedule.shortId, {
			mirrors: [{ repositoryId: mirror.shortId, enabled: true }],
		});
		await expect(backupsService.startMirrorSync(schedule.shortId, mirror.shortId)).rejects.toThrow(
			"No authorized machine",
		);
	});
});

test("mirror status can read each repository independently when copying is impossible", async ({ onTestFinished }) => {
	await registerNas();
	const source = await createTestRepository();
	const mirror = await createTestRepository({
		type: "rest",
		allowedAgentIds: ["nas"],
		config: { backend: "rest", url: "https://mirror.test" },
	});
	const schedule = await createTestBackupSchedule({ repositoryId: source.id });
	await createTestBackupScheduleMirror(schedule.id, mirror.id);
	const ready = vi.spyOn(agentManager, "findRepositoryAgent").mockImplementation((targets) => targets[0]);
	const password = vi
		.spyOn(repositorySecrets, "getOrganizationResticPassword")
		.mockResolvedValue(await cryptoUtils.sealSecret("default"));
	const dispatch = vi.spyOn(agentManager, "runResticCommand").mockReturnValue(Effect.succeed([]));
	onTestFinished(() => {
		ready.mockRestore();
		password.mockRestore();
		dispatch.mockRestore();
	});

	await withContext({ organizationId: TEST_ORG_ID }, async () => {
		await expect(backupsService.startMirrorSync(schedule.shortId, mirror.shortId)).rejects.toThrow(
			"No machine has access to both",
		);
		const { taskId } = await backupsService.startMirrorStatus(schedule.shortId, mirror.shortId);
		await waitForExpect(() =>
			expect(taskStore.findById({ organizationId: TEST_ORG_ID, taskId })?.status).toBe("succeeded"),
		);
		expect(dispatch.mock.calls.map(([id]) => id).sort()).toEqual(["local", "nas"]);
	});
});

test("network mirror failover refuses copy flags but accepts backup-only flags", async ({ onTestFinished }) => {
	await registerNas();
	const network = (name: string) =>
		createTestRepository({
			type: "rest",
			allowedAgentIds: ["local", "nas"],
			config: { backend: "rest", url: `https://${name}.test` },
		});
	const source = await network("source");
	const destination = await network("mirror");
	const ready = vi
		.spyOn(agentManager, "findRepositoryAgent")
		.mockImplementation((targets) => targets.find((target) => target.agentId === "nas"));
	const password = vi
		.spyOn(repositorySecrets, "getOrganizationResticPassword")
		.mockResolvedValue(await cryptoUtils.sealSecret("default"));
	const dispatch = vi.spyOn(agentManager, "runResticCommand").mockReturnValue(Effect.succeed({ success: true }));
	onTestFinished(() => {
		ready.mockRestore();
		password.mockRestore();
		dispatch.mockRestore();
	});

	const copy = (customResticParams: string[]) =>
		Effect.runPromise(
			withRepositoryRestic(source, (ops) => ops.copy(destination, { tag: "daily", customResticParams })),
		);
	await expect(copy(["--ignore-inode", "--pack-size 64"])).rejects.toThrow("Custom Restic copy options");
	expect(dispatch).not.toHaveBeenCalled();
	await expect(copy(["--ignore-inode"])).resolves.toEqual({ success: true });
});

test("only offers network mirrors for an agent disk and requires explicit reassignment when switching machines", async () => {
	const source = await agentDisk();
	const volume = await createTestVolume({
		agentId: "nas",
		sourceKind: "filesystem",
		type: null,
		trustedRootId: "files",
		relativePath: "",
		config: null,
	});
	const schedule = await createTestBackupSchedule({ volumeId: volume.id, repositoryId: source.id });
	const network = await createTestRepository({
		type: "rest",
		allowedAgentIds: ["nas"],
		config: { backend: "rest", url: "https://mirror.test" },
	});
	const server = await createTestRepository();
	const other = await agentDisk();
	await withContext({ organizationId: TEST_ORG_ID }, async () => {
		const choices = await backupsService.getMirrorCompatibility(schedule.shortId);
		for (const repo of [other, server]) {
			expect(choices).toContainEqual(expect.objectContaining({ repositoryId: repo.shortId, compatible: false }));
			await expect(
				backupsService.updateMirrors(schedule.shortId, {
					mirrors: [{ repositoryId: repo.shortId, enabled: true }],
				}),
			).rejects.toThrow();
		}
		expect(choices).toContainEqual({ repositoryId: network.shortId, compatible: true, reason: null });
		await backupsService.updateMirrors(schedule.shortId, {
			mirrors: [{ repositoryId: network.shortId, enabled: true }],
		});
		await expect(
			backupsService.updateSchedule(schedule.id, {
				repositoryId: network.shortId,
				cronExpression: schedule.cronExpression,
				enabled: true,
				retryDelay: 0,
				maxRetries: 0,
			}),
		).rejects.toThrow("Remove the mirrors");
	});
});

test.each([
	{ custom: true, snapshotIds: ["snapshot"], expected: ["snapshot"] },
	{ custom: false, snapshotIds: ["snapshot"], expected: ["snapshot"] },
	{ custom: false, snapshotIds: [], expected: undefined },
])(
	"prepares mirror credentials and selectors with custom password $custom and snapshots $snapshotIds",
	async ({ custom, snapshotIds, expected }) => {
		const ready = vi.spyOn(agentManager, "findRepositoryAgent").mockImplementation((targets) => targets[0]);
		const source = await agentDisk();
		source.config = {
			...source.config,
			isExistingRepository: true,
			customPassword: await cryptoUtils.sealSecret("source"),
		};
		const destination = await createTestRepository({
			type: "rest",
			allowedAgentIds: ["nas"],
			config: {
				backend: "rest",
				url: "https://mirror.test",
				username: "user",
				password: await cryptoUtils.sealSecret("auth"),
				isExistingRepository: custom,
				customPassword: custom ? await cryptoUtils.sealSecret("destination") : undefined,
			},
		});
		const password = vi
			.spyOn(repositorySecrets, "getOrganizationResticPassword")
			.mockResolvedValue(await cryptoUtils.sealSecret("default"));
		const dispatch = vi.spyOn(agentManager, "runResticCommand").mockReturnValue(Effect.succeed({ success: true }));
		try {
			await Effect.runPromise(
				withRepositoryRestic(source, (ops) =>
					ops.copy(destination, {
						tag: "daily",
						customResticParams: ["--no-lock"],
						snapshotIds,
					}),
				),
			);
			expect(password).toHaveBeenCalledTimes(custom ? 0 : 1);
			expect(dispatch).toHaveBeenCalledWith(
				"nas",
				expect.objectContaining({
					organizationId: TEST_ORG_ID,
					runtime: { password: "source" },
					command: {
						name: "restic.copy",
						tag: "daily",
						snapshotIds: expected,
						destinationConfig: expect.objectContaining({
							backend: "rest",
							password: "auth",
							isExistingRepository: true,
							customPassword: custom ? "destination" : "default",
						}),
					},
				}),
			);
			await expect(
				Effect.runPromise(
					withRepositoryRestic(source, (ops) =>
						ops.copy({ ...destination, organizationId: "other" }, { tag: "daily" }),
					),
				),
			).rejects.toThrow("same organization");
			const unsupportedDestination = await agentDisk();
			await expect(
				Effect.runPromise(
					withRepositoryRestic(source, (ops) => ops.copy(unsupportedDestination, { tag: "daily" })),
				),
			).rejects.toThrow("cannot receive mirrors");
			expect(dispatch).toHaveBeenCalledTimes(1);
		} finally {
			dispatch.mockRestore();
			password.mockRestore();
			ready.mockRestore();
		}
	},
);

test("restores the original mirrors when an insert fails after deletion", async ({ onTestFinished }) => {
	const { schedule, addMirror } = await setupMachineChange();
	const replacement = await createTestRepository();
	await withContext({ organizationId: TEST_ORG_ID }, async () => {
		const saved = await addMirror();
		sqlite.run(
			"CREATE TEMP TRIGGER reject_mirror BEFORE INSERT ON backup_schedule_mirrors_table BEGIN SELECT RAISE(ABORT, 'mirror write failed'); END",
		);
		onTestFinished(() => {
			sqlite.run("DROP TRIGGER reject_mirror");
		});
		await expect(
			backupsService.updateMirrors(schedule.id, {
				mirrors: [{ repositoryId: replacement.shortId, enabled: true }],
			}),
		).rejects.toThrow();
		expect(await backupsService.getMirrors(schedule.id)).toEqual(saved);
	});
});

test("concurrent mirror saves leave one complete replacement list", async () => {
	const schedule = await createTestBackupSchedule();
	const a = await createTestRepository();
	const b = await createTestRepository();
	await withContext({ organizationId: TEST_ORG_ID }, async () => {
		const results = await Promise.all(
			[a, b].map((repo) =>
				backupsService.updateMirrors(schedule.id, { mirrors: [{ repositoryId: repo.shortId, enabled: true }] }),
			),
		);
		expect(results.map((rows) => rows.map((row) => row.repositoryId))).toEqual([[a.shortId], [b.shortId]]);
		const saved = await backupsService.getMirrors(schedule.id);
		expect(saved).toHaveLength(1);
		expect([a.shortId, b.shortId]).toContain(saved[0].repositoryId);
	});
});

const changePrimary = (schedule: Awaited<ReturnType<typeof createTestBackupSchedule>>, repositoryId: string) =>
	backupsService.updateSchedule(schedule.id, {
		repositoryId,
		cronExpression: schedule.cronExpression,
		maxRetries: 0,
		retryDelay: 60000,
	});

test.each([true, false])("prevents promoting a mirror to primary while assigned (enabled %s)", async (enabled) => {
	const schedule = await createTestBackupSchedule();
	const mirror = await createTestRepository();
	await withContext({ organizationId: TEST_ORG_ID }, async () => {
		const original = await backupsService.updateMirrors(schedule.id, {
			mirrors: [{ repositoryId: mirror.shortId, enabled }],
		});
		const change = () => changePrimary(schedule, mirror.id);
		await expect(change()).rejects.toThrow("Cannot add the primary repository as a mirror");
		expect(await backupsService.getMirrors(schedule.id)).toEqual(original);
		await backupsService.updateMirrors(schedule.id, { mirrors: [] });
		expect((await change()).repositoryId).toBe(mirror.id);
	});
});

test("rejects a new primary with different REST credentials even for a disabled mirror", async () => {
	const schedule = await createTestBackupSchedule();
	const rest = async (username: string) =>
		createTestRepository({
			type: "rest",
			config: {
				backend: "rest",
				url: `https://${username}.test`,
				username,
				password: await cryptoUtils.sealSecret(username),
			},
		});
	const mirror = await rest("mirror");
	const source = await rest("source");
	await withContext({ organizationId: TEST_ORG_ID }, async () => {
		await backupsService.updateMirrors(schedule.id, { mirrors: [{ repositoryId: mirror.id, enabled: false }] });
		await expect(changePrimary(schedule, source.id)).rejects.toThrow("different credentials");
		expect(await backupsService.getMirrorCompatibility(schedule.id)).toContainEqual(
			expect.objectContaining({ repositoryId: mirror.shortId, compatible: true }),
		);
	});
});

test("rejects a primary change if mirrors are replaced during credential validation", async ({ onTestFinished }) => {
	const schedule = await createTestBackupSchedule();
	const mirror = await createTestRepository();
	const source = await createTestRepository();
	await withContext({ organizationId: TEST_ORG_ID }, async () => {
		const assign = (repositoryId: string) =>
			backupsService.updateMirrors(schedule.id, { mirrors: [{ repositoryId, enabled: true }] });
		await assign(mirror.id);
		const check = vi.spyOn(backendCompatibility, "getMirrorIncompatibility").mockImplementationOnce(async () => {
			await assign(source.id);
			return null;
		});
		onTestFinished(() => check.mockRestore());
		await expect(changePrimary(schedule, source.id)).rejects.toThrow("mirrors changed");
	});
});

test("a primary change rechecks grants when the mirror row stays the same", async ({ onTestFinished }) => {
	const volume = await createTestVolume();
	await registerNas();
	const original = await createTestRepository({ type: "rest", allowedAgentIds: ["local", "nas"] });
	const schedule = await createTestBackupSchedule({ volumeId: volume.id, repositoryId: original.id });
	const mirror = await createTestRepository({ type: "rest", allowedAgentIds: ["local", "nas"] });
	const source = await createTestRepository({ type: "rest", allowedAgentIds: ["local"] });
	await createTestBackupScheduleMirror(schedule.id, mirror.id);
	await withContext({ organizationId: TEST_ORG_ID }, async () => {
		const check = vi.spyOn(backendCompatibility, "getMirrorIncompatibility").mockImplementationOnce(async () => {
			db.transaction((tx) => replaceRepositoryAccess(tx, mirror, ["nas"]));
			return null;
		});
		onTestFinished(() => check.mockRestore());
		await expect(changePrimary(schedule, source.id)).rejects.toThrow("Repository access changed");
	});
});

test("a completed backup cannot dispatch to mirrors assigned to a new primary", async ({ onTestFinished }) => {
	const schedule = await createTestBackupSchedule();
	const source = await createTestRepository();
	await withContext({ organizationId: TEST_ORG_ID }, async () => {
		const execution = await backupsService.validateBackupExecution(schedule.id);
		if (execution.type !== "success") throw new Error("Backup did not start");
		await changePrimary(schedule, source.id);
		const other = await createTestRepository();
		await backupsService.updateMirrors(schedule.id, {
			mirrors: [
				{ repositoryId: schedule.repositoryId, enabled: true },
				{ repositoryId: other.id, enabled: true },
			],
		});
		const dispatch = vi.spyOn(commands, "createMirrorSync").mockImplementation(() => {
			throw new Error("Unexpected mirror sync");
		});
		onTestFinished(() => dispatch.mockRestore());
		await startPostBackupMirrorSyncs(execution.context, schedule.id, { snapshot_id: "snapshot" });
		expect(dispatch).not.toHaveBeenCalled();
		const mirrors = await backupsService.getMirrors(schedule.id);
		expect(mirrors).toHaveLength(2);
		for (const mirror of mirrors) {
			expect(mirror.lastSyncTask).toMatchObject({
				status: "failed",
				error: expect.stringContaining("Primary repository changed"),
			});
			if (!mirror.lastSyncTask) throw new Error("Missing mirror task");
			const task = taskStore.findById({ organizationId: TEST_ORG_ID, taskId: mirror.lastSyncTask.id });
			expect(task?.input).toMatchObject({ sourceRepositoryId: schedule.repositoryId, snapshotIds: ["snapshot"] });
		}
	});
});

test("incompatible mirrors show a failed sync in the job history", async ({ onTestFinished }) => {
	const schedule = await createTestBackupSchedule();
	const mirror = await createTestRepository();
	await withContext({ organizationId: TEST_ORG_ID }, async () => {
		await backupsService.updateMirrors(schedule.id, { mirrors: [{ repositoryId: mirror.id, enabled: true }] });
		const execution = await backupsService.validateBackupExecution(schedule.id);
		if (execution.type !== "success") throw new Error("Backup did not start");
		const check = vi
			.spyOn(backendCompatibility, "getMirrorCredentialConflict")
			.mockResolvedValue("Incompatible credentials");
		onTestFinished(() => check.mockRestore());
		await startPostBackupMirrorSyncs(execution.context, schedule.id, { snapshot_id: "snapshot" });
		await waitForExpect(async () => {
			const [saved] = await backupsService.getMirrors(schedule.id);
			expect(saved.lastSyncTask).toMatchObject({
				status: "failed",
				error: expect.stringContaining("Incompatible credentials"),
			});
		});
	});
});

test("controller checks copy options when editing either a schedule or its mirrors", async () => {
	await registerNas();
	const volume = await createTestVolume({
		agentId: "nas",
		sourceKind: "filesystem",
		type: null,
		config: null,
		trustedRootId: "files",
		relativePath: "",
	});
	const network = (name: string) =>
		createTestRepository({
			name,
			type: "rest",
			allowedAgentIds: ["nas"],
			config: { backend: "rest", url: `https://${name}.test` },
		});
	const primary = await network("primary");
	const mirror = await network("mirror");
	const schedule = await createTestBackupSchedule({
		volumeId: volume.id,
		repositoryId: primary.id,
		customResticParams: ["--pack-size 64"],
	});
	const setOptions = (customResticParams: string[]) =>
		backupsService.updateSchedule(schedule.id, {
			repositoryId: primary.shortId,
			cronExpression: schedule.cronExpression,
			enabled: true,
			retryDelay: 0,
			maxRetries: 0,
			customResticParams,
		});
	const addMirror = () =>
		backupsService.updateMirrors(schedule.shortId, {
			mirrors: [{ repositoryId: mirror.shortId, enabled: false }],
		});

	await withControllerDeployment(() =>
		withContext({ organizationId: TEST_ORG_ID }, async () => {
			const choices = await backupsService.getMirrorCompatibility(schedule.shortId);
			expect(choices).toContainEqual(
				expect.objectContaining({
					repositoryId: mirror.shortId,
					compatible: false,
					reason: expect.stringContaining("Custom Restic copy options"),
				}),
			);
			await expect(addMirror()).rejects.toThrow("Custom Restic copy options");
			await setOptions(["--ignore-inode"]);
			await addMirror();
			await expect(setOptions(["--pack-size 64"])).rejects.toThrow("Custom Restic copy options");
			expect(
				(await db.query.backupSchedulesTable.findFirst({ where: { id: schedule.id } }))?.customResticParams,
			).toEqual(["--ignore-inode"]);
		}),
	);
});
