import { useBareDeployment } from "~/test/helpers/application-context";
import { Effect, Layer } from "effect";
import { afterAll, beforeEach, expect, test, vi } from "vitest";
import { fromPartial } from "@total-typescript/shoehorn";
import { config } from "../../../core/config";
import { Scheduler, type Job } from "../../../core/scheduler";
import { VolumeHost, getVolumeHost } from "../../volumes/volume-host/service";
import { ExecutionPlanner } from "~/server/execution/planner";
import { agentConnectionsLayer } from "../../agents/controller/layer";
import { getStorageDiscovery, StorageDiscovery } from "../../system/storage-discovery/service";
import { controllerPlanner } from "~/test/helpers/execution-planner";
import { testStorageDiscovery } from "~/test/helpers/storage-discovery";
import { bindApplicationContext } from "../../../runtime/application-context";
import { initializeDatabase, startBackgroundWork } from "../shared";
import { acquireApplication } from "../bootstrap";

useBareDeployment();

const mocks = vi.hoisted(() => ({
	runDbMigrations: vi.fn(async () => undefined),
	runMigrations: vi.fn(async () => undefined),
	ensureLocalAgent: vi.fn(async () => undefined),
	markStaleRemoteAgentsOffline: vi.fn(async () => undefined),
	startAgentController: vi.fn(async () => undefined),
	startLocalAgent: vi.fn(async () => undefined),
	stopAgentController: vi.fn(async () => undefined),
	startup: vi.fn(async () => undefined),
	prepareLocalVolumes: vi.fn(async () => undefined),
	initializeRepositories: vi.fn(async () => undefined),
	standardJobs: vi.fn((): Job[] => []),
	unmountLocalVolumes: vi.fn(async () => undefined),
}));

vi.mock("../../repositories/initialize-pending", () => ({
	startRepositoryInitialization: () => Effect.promise(mocks.initializeRepositories),
}));
vi.mock("../../../db/db", () => ({ runDbMigrations: mocks.runDbMigrations }));
vi.mock("../../volumes/volume-host/lifecycle", () => ({
	prepareLocalVolumes: mocks.prepareLocalVolumes,
	unmountLocalVolumes: mocks.unmountLocalVolumes,
}));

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
vi.mock("../../../jobs/standard", () => ({ standardJobs: mocks.standardJobs }));
vi.mock("../startup", () => ({
	prepareStartup: mocks.startup,
}));

const stopScheduler = vi.spyOn(Scheduler.prototype, "stop");

afterAll(() => stopScheduler.mockRestore());

beforeEach(() => {
	stopScheduler.mockClear();
	for (const mock of Object.values(mocks)) {
		mock.mockClear();
	}
});

test("controller deployment cannot start the standard runtime", async () => {
	const mode = config.deploymentMode;
	try {
		config.deploymentMode = "controller";
		await expect(acquireApplication()).rejects.toThrow("Controller deployment is not available");
		expect(mocks.runDbMigrations).not.toHaveBeenCalled();
		expect(mocks.startLocalAgent).not.toHaveBeenCalled();
	} finally {
		config.deploymentMode = mode;
	}
});

test("shared jobs run without a local host and drain tracked work after connections close", async () => {
	const services = Layer.merge(agentConnectionsLayer, Layer.succeed(StorageDiscovery, testStorageDiscovery)).pipe(
		Layer.provideMerge(Layer.succeed(ExecutionPlanner, controllerPlanner)),
	);
	const scheduler = new Scheduler();
	const pending = Promise.withResolvers<void>();
	const tick = Promise.withResolvers<StorageDiscovery["Service"]>();
	const aborted = vi.fn();
	const job: Job = {
		cron: "* * * * * *",
		async run({ track, signal }) {
			signal.addEventListener("abort", aborted, { once: true });
			track(pending.promise);
			tick.resolve(getStorageDiscovery());
		},
	};
	const startup = Effect.gen(function* () {
		const run = bindApplicationContext(yield* Effect.context<Layer.Success<typeof services>>());
		expect(() => run(getVolumeHost)).toThrow("Volume host is unavailable");
		yield* startBackgroundWork([], scheduler, run, () => [job]);
		return yield* Effect.promise(() => tick.promise).pipe(Effect.timeout("2 seconds"));
	});

	await Effect.runPromise(initializeDatabase(Effect.void));
	const discovery = await Effect.runPromise(startup.pipe(Effect.scoped, Effect.provide(services)));
	expect(discovery).toBe(testStorageDiscovery);
	expect(aborted).toHaveBeenCalledBefore(mocks.stopAgentController);

	const drained = vi.fn();
	const draining = scheduler.drain().then(drained);
	await Bun.sleep(0);
	expect(drained).not.toHaveBeenCalled();
	pending.resolve();
	await draining;
	expect(drained).toHaveBeenCalledOnce();

	expect(mocks.runMigrations).toHaveBeenCalledOnce();
	expect(mocks.markStaleRemoteAgentsOffline).toHaveBeenCalledOnce();
	expect(mocks.initializeRepositories).toHaveBeenCalledOnce();
	expect(mocks.ensureLocalAgent).not.toHaveBeenCalled();
	expect(mocks.startLocalAgent).not.toHaveBeenCalled();
	expect(mocks.prepareLocalVolumes).not.toHaveBeenCalled();
	expect(mocks.unmountLocalVolumes).not.toHaveBeenCalled();
});

test("requests, startup, scheduled work and shutdown share the installed volume host", async () => {
	let startup: VolumeHost["Service"] | undefined;
	let scheduled: VolumeHost["Service"] | undefined;
	let shutdown: VolumeHost["Service"] | undefined;
	mocks.prepareLocalVolumes.mockImplementationOnce(async () => {
		startup = getVolumeHost();
		return undefined;
	});
	mocks.standardJobs.mockReturnValueOnce([
		{
			cron: "* * * * * *",
			async run() {
				scheduled = getVolumeHost();
			},
		},
	]);
	mocks.unmountLocalVolumes.mockImplementationOnce(async () => {
		shutdown = getVolumeHost();
		return undefined;
	});

	const app = await acquireApplication();
	const host = await app.runPromise(VolumeHost);
	try {
		expect(startup).toBe(host);
		expect(app.run(getVolumeHost)).toBe(host);
		await vi.waitFor(() => expect(scheduled).toBe(host), { timeout: 2000 });
	} finally {
		await app.release();
	}
	expect(shutdown).toBe(host);
	expect(getVolumeHost).toThrow("Volume host is unavailable");
});

test("the Nitro plugin bootstraps once and shuts down on close", async () => {
	const hook = vi.fn();
	const { default: bootstrapPlugin } = await import("../../../../nitro/plugins/bootstrap");

	await bootstrapPlugin(fromPartial({ hooks: { hook } }));

	expect(mocks.startAgentController).toHaveBeenCalledOnce();
	expect(mocks.startLocalAgent).toHaveBeenCalledOnce();
	expect(mocks.runDbMigrations).toHaveBeenCalledBefore(mocks.ensureLocalAgent);
	expect(mocks.ensureLocalAgent).toHaveBeenCalledBefore(mocks.runMigrations);
	expect(mocks.runMigrations).toHaveBeenCalledBefore(mocks.markStaleRemoteAgentsOffline);
	expect(mocks.markStaleRemoteAgentsOffline).toHaveBeenCalledBefore(mocks.startAgentController);
	expect(mocks.startup).toHaveBeenCalledBefore(mocks.prepareLocalVolumes);
	expect(mocks.prepareLocalVolumes).toHaveBeenCalledBefore(mocks.startLocalAgent);
	expect(mocks.startLocalAgent).toHaveBeenCalledBefore(mocks.initializeRepositories);

	const close = hook.mock.calls.find(([name]) => name === "close")?.[1] as () => Promise<void>;

	await close();

	expect(stopScheduler).toHaveBeenCalledBefore(mocks.stopAgentController);
	expect(mocks.stopAgentController.mock.invocationCallOrder[0]).toBeLessThan(
		mocks.unmountLocalVolumes.mock.invocationCallOrder[0]!,
	);
});

test.each(["startup", "prepareLocalVolumes", "startLocalAgent", "initializeRepositories"] as const)(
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

test("failed registration releases earlier timers before another application starts", async () => {
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	const run = vi.fn(async () => undefined);
	const job = { cron: "* * * * *", run };
	mocks.standardJobs.mockReturnValueOnce([job, { cron: "invalid", run }]).mockReturnValueOnce([job]);

	try {
		await expect(acquireApplication()).rejects.toThrow();
		expect(vi.getTimerCount()).toBe(0);

		const retry = await acquireApplication();
		try {
			await vi.advanceTimersByTimeAsync(60_000);
			expect(run).toHaveBeenCalledOnce();
		} finally {
			await retry.release();
		}
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
	}
});

test("scheduler failure still stops the agent before failing shutdown", async () => {
	const schedulerError = new Error("scheduler stop failed");

	stopScheduler.mockImplementationOnce(() => {
		throw schedulerError;
	});

	const app = await acquireApplication();

	await expect(app.release()).rejects.toBe(schedulerError);

	expect(mocks.stopAgentController).toHaveBeenCalledOnce();
	expect(mocks.unmountLocalVolumes).toHaveBeenCalledOnce();
});

test("concurrent close requests share one application cleanup", async () => {
	const hook = vi.fn();
	const { default: bootstrapPlugin } = await import("../../../../nitro/plugins/bootstrap");

	await bootstrapPlugin(fromPartial({ hooks: { hook } }));

	const close = hook.mock.calls.find(([name]) => name === "close")?.[1] as () => Promise<void>;

	await Promise.all([close(), close()]);

	expect(stopScheduler).toHaveBeenCalledOnce();
	expect(mocks.stopAgentController).toHaveBeenCalledOnce();
	expect(mocks.unmountLocalVolumes).toHaveBeenCalledOnce();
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
		expect(stopScheduler).not.toHaveBeenCalled();
	} finally {
		startup.resolve(undefined);
		await starting;
		await closing;
	}

	expect(mocks.standardJobs).toHaveBeenCalledBefore(stopScheduler);
});

test("a failed connection layer leaves host volumes untouched", async () => {
	mocks.startAgentController.mockRejectedValueOnce(new Error("controller failed"));

	await expect(acquireApplication()).rejects.toThrow("controller failed");
	expect(mocks.startup).not.toHaveBeenCalled();
	expect(mocks.unmountLocalVolumes).not.toHaveBeenCalled();
});

test.each(["startup", "prepareLocalVolumes"] as const)(
	"failed %s drains connections before cleaning up mounts",
	async (phase) => {
		mocks[phase].mockRejectedValueOnce(new Error("preparation failed"));

		await expect(acquireApplication()).rejects.toThrow("preparation failed");
		expect(mocks.startLocalAgent).not.toHaveBeenCalled();
		expect(mocks.stopAgentController).toHaveBeenCalledBefore(mocks.unmountLocalVolumes);
	},
);
