import { Effect } from "effect";
import { afterEach, expect, test, vi } from "vitest";
import { Scheduler } from "~/server/core/scheduler";
import { db } from "~/server/db/db";
import { volumesTable, type Volume } from "~/server/db/schema";
import { agentManager, AgentUnavailable } from "~/server/modules/agents/agents-manager";
import { LOCAL_AGENT_ID } from "~/server/modules/agents/constants";
import { createTrustedFilesystemSource } from "~/server/modules/volumes/__tests__/trusted-filesystem-source.fixture";
import * as volumeHost from "~/server/modules/volumes/volume-host";
import { volumeService } from "~/server/modules/volumes/volume.service";
import { createTestSession } from "~/test/helpers/auth";
import { createTestVolume } from "~/test/helpers/volume";
import {
	FilesystemSourceHealthCheckJob,
	FilesystemSourceRecoveryJob,
	ManagedVolumeHealthCheckJob,
	VolumeAutoRemountJob,
} from "../source-health";

const context = (signal = new AbortController().signal) => ({ signal, track: vi.fn() });

const createLocalSource = (organizationId: string, status: Volume["status"]) =>
	createTestVolume({
		organizationId,
		sourceKind: "filesystem",
		type: null,
		config: null,
		trustedRootId: "home",
		relativePath: "",
		status,
	});

afterEach(async () => {
	vi.restoreAllMocks();
	await db.delete(volumesTable);
});

test("managed scans and remounts only visit managed sources on the local host", async () => {
	const { organizationId } = await createTestSession();
	const { agentId } = await createTrustedFilesystemSource(organizationId);
	await createTestVolume({ organizationId, agentId, status: "error" });
	await createTestVolume({ organizationId, agentId, status: "mounted" });
	await createLocalSource(organizationId, "mounted");
	await createLocalSource(organizationId, "error");
	const directory = await createTestVolume({ organizationId, status: "unmounted" });
	const failed = await createTestVolume({ organizationId, status: "error" });
	const check = vi.spyOn(volumeService, "ensureHealthyVolume").mockResolvedValue({ ready: true, remounted: false });

	const ctx = context();
	await new ManagedVolumeHealthCheckJob().run(ctx);
	expect(check).toHaveBeenCalledExactlyOnceWith(directory, ctx.signal);

	check.mockClear();
	await new VolumeAutoRemountJob().run(ctx);
	expect(check).toHaveBeenCalledExactlyOnceWith(failed, ctx.signal);
});

test("filesystem scans isolate offline machines and retry only failed sources in their own organization", async () => {
	const { organizationId } = await createTestSession();
	const offline = await createTrustedFilesystemSource(organizationId, "offline");
	const other = await createTestSession();
	const local = await createLocalSource(other.organizationId, "mounted");
	await createLocalSource(organizationId, "unmounted");
	await createTestVolume({ organizationId, status: "mounted" });
	await createTestVolume({ organizationId, status: "error" });

	const backend = vi.spyOn(volumeHost, "createVolumeBackend");
	const runCommand = vi.spyOn(agentManager, "runFilesystemCommand");
	const success = Effect.succeed({ name: "filesystem.statfs" as const, result: { total: 100, used: 10, free: 90 } });
	runCommand.mockImplementation((agentId) =>
		agentId === offline.agentId ? Effect.fail(new AgentUnavailable({ message: "Agent is offline" })) : success,
	);
	await new FilesystemSourceHealthCheckJob().run(context());

	expect(runCommand).toHaveBeenCalledTimes(2);
	expect(runCommand).toHaveBeenCalledWith(LOCAL_AGENT_ID, other.organizationId, {
		name: "filesystem.statfs",
		source: { rootId: "home", relativePath: "" },
	});
	const readOffline = () => db.query.volumesTable.findFirst({ where: { id: offline.volume.id } });
	expect(await readOffline()).toMatchObject({
		status: "error",
		lastError: expect.stringContaining("Agent is offline"),
	});
	expect(await db.query.volumesTable.findFirst({ where: { id: local.id } })).toMatchObject({ status: "mounted" });

	runCommand.mockClear().mockReturnValue(success);
	await new FilesystemSourceRecoveryJob().run(context());
	expect(runCommand).toHaveBeenCalledExactlyOnceWith(offline.agentId, organizationId, {
		name: "filesystem.statfs",
		source: { rootId: "photos", relativePath: "family" },
	});
	expect(await readOffline()).toMatchObject({ status: "mounted", lastError: null });
	expect(backend).not.toHaveBeenCalled();
});

test("a blocked half-hour scan cannot delay or duplicate recovery of failed sources", async () => {
	const { organizationId } = await createTestSession();
	const { volume } = await createTrustedFilesystemSource(organizationId);
	const failed = await createLocalSource(organizationId, "error");
	const unblock = Promise.withResolvers<void>();
	const check = vi.spyOn(volumeService, "ensureHealthyVolume").mockImplementation(async (source) => {
		if (source.id === volume.id) await unblock.promise;
		return { ready: true, remounted: false };
	});

	vi.useFakeTimers({ now: new Date(2026, 0, 1, 9, 59, 59) });
	const scheduler = new Scheduler();
	try {
		scheduler.start([new FilesystemSourceHealthCheckJob(), new FilesystemSourceRecoveryJob()]);
		await vi.advanceTimersByTimeAsync(1000);
		expect(check).toHaveBeenCalledWith(volume, expect.any(AbortSignal));
		expect(check).toHaveBeenCalledWith(failed, expect.any(AbortSignal));
		unblock.resolve();
		await scheduler.drain();
		expect(check).toHaveBeenCalledTimes(2);
	} finally {
		unblock.resolve();
		scheduler.stop();
		await scheduler.drain();
		vi.useRealTimers();
	}
});

test("shutdown interrupts an active probe without recording an error or starting another probe", async () => {
	const { organizationId } = await createTestSession();
	await createTrustedFilesystemSource(organizationId);
	await createTrustedFilesystemSource(organizationId);
	const before = await db.query.volumesTable.findMany();
	const started = Promise.withResolvers<void>();
	const released = vi.fn();
	const runCommand = vi.spyOn(agentManager, "runFilesystemCommand");
	runCommand.mockReturnValue(
		Effect.sync(() => started.resolve()).pipe(Effect.andThen(Effect.never), Effect.ensuring(Effect.sync(released))),
	);
	const controller = new AbortController();
	const run = new FilesystemSourceHealthCheckJob().run(context(controller.signal));
	await started.promise;
	controller.abort();
	await run;

	expect(released).toHaveBeenCalledOnce();
	expect(runCommand).toHaveBeenCalledOnce();
	expect(await db.query.volumesTable.findMany()).toEqual(before);
});
