import { Effect } from "effect";
import { beforeEach, expect, test, vi } from "vitest";
import { fromPartial } from "@total-typescript/shoehorn";
import { acquireApplication } from "../bootstrap";

const mocks = vi.hoisted(() => ({
	runDbMigrations: vi.fn(async () => undefined),
	runMigrations: vi.fn(async () => undefined),
	ensureLocalAgent: vi.fn(async () => undefined),
	markStaleRemoteAgentsOffline: vi.fn(async () => undefined),
	startAgentController: vi.fn(async () => undefined),
	startLocalAgent: vi.fn(async () => undefined),
	stopAgentController: vi.fn(async () => undefined),
	startup: vi.fn(async () => undefined),
	initializeRepositories: vi.fn(async () => undefined),
	activateScheduledJobs: vi.fn(async () => undefined),
	stopScheduler: vi.fn(() => undefined),
	drainScheduler: vi.fn(async () => undefined),
	findVolumes: vi.fn(async () => [{ shortId: "local-volume", organizationId: "org-1", name: "Local volume" }]),
	unmountVolume: vi.fn(async () => ({ status: "unmounted", error: undefined })),
}));

vi.mock("../../repositories/initialize-pending", () => ({
	startRepositoryInitialization: () => Effect.promise(mocks.initializeRepositories),
}));
vi.mock("../../../db/db", () => ({
	runDbMigrations: mocks.runDbMigrations,
	db: { query: { volumesTable: { findMany: mocks.findVolumes } } },
}));

vi.mock("../../../core/scheduler", () => ({
	Scheduler: class {
		stop = mocks.stopScheduler;
		drain = mocks.drainScheduler;
	},
}));
vi.mock("../../volumes/volume.service", () => ({ volumeService: { unmountVolume: mocks.unmountVolume } }));

vi.mock("../../agents/controller/registry", () => ({
	createAgentController: () => ({
		start: Effect.promise(mocks.startAgentController),
		stop: Effect.promise(mocks.stopAgentController),
	}),
}));
vi.mock("../../agents/local/supervisor", () => ({
	makeLocalAgentSupervisor: () => Effect.succeed({ start: Effect.promise(mocks.startLocalAgent) }),
}));

vi.mock("../../agents/agents.service", () => ({
	agentsService: {
		ensureLocalAgent: mocks.ensureLocalAgent,
		markStaleRemoteAgentsOffline: mocks.markStaleRemoteAgentsOffline,
	},
}));

vi.mock("../migrations", () => ({ runMigrations: mocks.runMigrations }));
vi.mock("../startup", () => ({
	prepareStartup: mocks.startup,
	activateScheduledJobs: mocks.activateScheduledJobs,
}));

beforeEach(() => {
	for (const mock of Object.values(mocks)) {
		mock.mockClear();
	}
});

test("the Nitro plugin bootstraps once and shuts down on close", async () => {
	const hook = vi.fn();
	const { default: bootstrapPlugin } = await import("../../../../nitro/plugins/bootstrap");

	await bootstrapPlugin(fromPartial({ hooks: { hook } }));

	expect(mocks.startAgentController).toHaveBeenCalledOnce();
	expect(mocks.startLocalAgent).toHaveBeenCalledOnce();
	expect(mocks.startup).toHaveBeenCalledBefore(mocks.startLocalAgent);
	expect(mocks.startLocalAgent).toHaveBeenCalledBefore(mocks.initializeRepositories);

	const close = hook.mock.calls.find(([name]) => name === "close")?.[1] as () => Promise<void>;

	await close();

	expect(mocks.stopScheduler.mock.invocationCallOrder[0]).toBeLessThan(
		mocks.stopAgentController.mock.invocationCallOrder[0]!,
	);
	expect(mocks.stopAgentController.mock.invocationCallOrder[0]).toBeLessThan(
		mocks.unmountVolume.mock.invocationCallOrder[0]!,
	);
});

test.each(["startup", "startLocalAgent", "initializeRepositories", "activateScheduledJobs"] as const)(
	"requests wait for %s before reaching the application",
	async (phase) => {
		const startup = Promise.withResolvers<undefined>();
		mocks[phase].mockReturnValueOnce(startup.promise);
		const fetch = vi.fn(() => new Response("ready"));
		const { default: bootstrapPlugin } = await import("../../../../nitro/plugins/bootstrap");
		const hook = vi.fn();
		const app = fromPartial<Parameters<typeof bootstrapPlugin>[0]>({ hooks: { hook }, fetch });
		const starting = bootstrapPlugin(app);
		const request = new Request("http://zerobyte.test/api/v1/backups");
		const response = app.fetch(request);

		try {
			await vi.waitFor(() => expect(mocks[phase]).toHaveBeenCalledOnce());
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			startup.resolve(undefined);
			await starting;
			await response;
			await hook.mock.calls[0]![1]();
		}

		expect(fetch).toHaveBeenCalledExactlyOnceWith(request);
		expect(await (await response).text()).toBe("ready");
	},
);

test("scheduler failure still stops the agent before failing shutdown", async () => {
	const schedulerError = new Error("scheduler stop failed");

	mocks.stopScheduler.mockImplementationOnce(() => {
		throw schedulerError;
	});

	const app = await acquireApplication();

	await expect(app.release()).rejects.toBe(schedulerError);

	expect(mocks.stopAgentController).toHaveBeenCalledOnce();
	expect(mocks.unmountVolume).toHaveBeenCalledOnce();
});

test("a failed volume unmount does not prevent the remaining volumes from unmounting", async () => {
	mocks.findVolumes.mockResolvedValueOnce([
		{ shortId: "first-volume", organizationId: "org-1", name: "First volume" },
		{ shortId: "second-volume", organizationId: "org-1", name: "Second volume" },
	]);
	mocks.unmountVolume.mockRejectedValueOnce(new Error("unmount failed"));

	const { unmountLocalVolumes } = await import("../shutdown");

	await expect(unmountLocalVolumes()).rejects.toThrow("Failed to unmount local volumes");

	expect(mocks.unmountVolume).toHaveBeenNthCalledWith(1, "first-volume", { persistStatus: false });
	expect(mocks.unmountVolume).toHaveBeenNthCalledWith(2, "second-volume", { persistStatus: false });
});

test("concurrent close requests share one application cleanup", async () => {
	const hook = vi.fn();
	const { default: bootstrapPlugin } = await import("../../../../nitro/plugins/bootstrap");

	await bootstrapPlugin(fromPartial({ hooks: { hook } }));

	const close = hook.mock.calls.find(([name]) => name === "close")?.[1] as () => Promise<void>;

	await Promise.all([close(), close()]);

	expect(mocks.stopScheduler).toHaveBeenCalledOnce();
	expect(mocks.stopAgentController).toHaveBeenCalledOnce();
	expect(mocks.unmountVolume).toHaveBeenCalledOnce();
});

test("close during startup waits until scheduled work has been activated before stopping it", async () => {
	const startup = Promise.withResolvers<undefined>();
	mocks.startLocalAgent.mockReturnValueOnce(startup.promise);
	const hook = vi.fn();
	const { default: bootstrapPlugin } = await import("../../../../nitro/plugins/bootstrap");
	const starting = bootstrapPlugin(fromPartial({ hooks: { hook } }));

	await vi.waitFor(() => expect(mocks.startLocalAgent).toHaveBeenCalledOnce());

	const close = hook.mock.calls.find(([name]) => name === "close")?.[1] as () => Promise<void>;
	const closing = close();

	try {
		await Promise.resolve();
		expect(mocks.stopScheduler).not.toHaveBeenCalled();
	} finally {
		startup.resolve(undefined);
		await starting;
		await closing;
	}

	expect(mocks.activateScheduledJobs.mock.invocationCallOrder[0]).toBeLessThan(
		mocks.stopScheduler.mock.invocationCallOrder[0]!,
	);
});

test("a failed connection layer leaves host volumes untouched", async () => {
	mocks.startAgentController.mockRejectedValueOnce(new Error("controller failed"));

	await expect(acquireApplication()).rejects.toThrow("controller failed");
	expect(mocks.startup).not.toHaveBeenCalled();
	expect(mocks.unmountVolume).not.toHaveBeenCalled();
});

test("failed startup preparation drains connections before cleaning up mounts", async () => {
	mocks.startup.mockRejectedValueOnce(new Error("preparation failed"));

	await expect(acquireApplication()).rejects.toThrow("preparation failed");
	expect(mocks.startLocalAgent).not.toHaveBeenCalled();
	expect(mocks.stopAgentController).toHaveBeenCalledBefore(mocks.unmountVolume);
});
