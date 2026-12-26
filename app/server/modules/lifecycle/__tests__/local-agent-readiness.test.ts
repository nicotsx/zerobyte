import { useBareDeployment } from "~/test/helpers/application-context";
import { EventEmitter } from "node:events";
import { fromPartial } from "@total-typescript/shoehorn";
import { Effect } from "effect";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { getAgentRuntimeState } from "../../agents/helpers/runtime-state";
import { getVolumeHost } from "../../volumes/volume-host/service";
import { acquireApplication } from "../bootstrap";

useBareDeployment();

const mocks = vi.hoisted(() => ({
	spawn: vi.fn(),
	waitForReady: vi.fn(async () => true),
	stopController: vi.fn(),
	stopListener: vi.fn(async () => undefined),
	prepareStartup: vi.fn(async () => undefined),
	initializeRepositories: vi.fn(async () => undefined),
	startScheduler: vi.fn(() => undefined),
	stopScheduler: vi.fn(() => undefined),
	drainScheduler: vi.fn(async () => undefined),
	unmount: vi.fn(async () => undefined),
}));

vi.mock("../../repositories/initialize-pending", () => ({
	startRepositoryInitialization: () => Effect.promise(mocks.initializeRepositories),
}));
vi.mock(import("node:child_process"), async (original) => ({ ...(await original()), spawn: mocks.spawn }));
vi.mock("../../../core/scheduler", () => ({
	Scheduler: class {
		start = mocks.startScheduler;
		stop = mocks.stopScheduler;
		drain = mocks.drainScheduler;
	},
}));
vi.mock("../../../db/db", () => ({ runDbMigrations: async () => undefined }));
vi.mock("../migrations", () => ({ runMigrations: async () => undefined }));
vi.mock("../../agents/agents.service", () => ({
	agentsService: { ensureLocalAgent: async () => undefined, markStaleRemoteAgentsOffline: async () => undefined },
}));
vi.mock("../../agents/helpers/tokens", () => ({ deriveLocalAgentToken: async () => "test-token" }));
vi.mock("../../agents/controller/registry", () => ({
	createAgentController: () => ({
		start: Effect.void,
		stop: Effect.sync(mocks.stopController),
		disconnect: () => Effect.succeed(true),
		waitForReady: () => Effect.promise(mocks.waitForReady),
	}),
}));
vi.mock("../../../jobs/standard", () => ({ standardJobs: () => [] }));
vi.mock("../../../jobs/shared", () => ({ sharedJobs: () => [] }));
vi.mock("../startup", () => ({
	prepareStartup: mocks.prepareStartup,
}));
vi.mock("../../volumes/volume-host/lifecycle", () => ({
	prepareLocalVolumes: async () => undefined,
	unmountLocalVolumes: mocks.unmount,
}));

const kill = vi.fn();
beforeEach(() => {
	vi.clearAllMocks();
	mocks.spawn.mockImplementation(() => {
		const child = Object.assign(new EventEmitter(), {
			exitCode: null as number | null,
			signalCode: null,
			kill,
		});
		kill.mockImplementation(() => {
			child.exitCode = 0;
			child.emit("exit", 0, null);
			return true;
		});
		return child;
	});
	vi.spyOn(Bun, "serve").mockReturnValue(fromPartial({ port: 4567, stop: mocks.stopListener }));
});

afterEach(() => vi.restoreAllMocks());

test("reload during startup shares one worker and waits for readiness before scheduling", async () => {
	const ready = Promise.withResolvers<boolean>();
	mocks.waitForReady.mockReturnValueOnce(ready.promise);
	const firstPlugin = await import("../../../../nitro/plugins/bootstrap");
	const firstHooks = vi.fn();
	const first = firstPlugin.default(fromPartial({ hooks: { hook: firstHooks } }));
	await vi.waitFor(() => expect(mocks.waitForReady).toHaveBeenCalledOnce());
	const original = (await import("../../agents/helpers/runtime-state")).getAgentRuntimeState();
	void original.registerBackup({
		agentId: "local",
		scheduleId: 42,
		jobId: "job-1",
		scheduleShortId: "schedule-1",
		onProgress: vi.fn(),
	});

	vi.resetModules();
	const reloaded = await import("../../../../nitro/plugins/bootstrap");
	const secondHooks = vi.fn();
	const second = reloaded.default(fromPartial({ hooks: { hook: secondHooks } }));
	const state = await import("../../agents/helpers/runtime-state");
	expect(state.getAgentRuntimeState().controller).toBe(original.controller);
	expect(state.getAgentRuntimeState().hasActiveBackup("local")).toBe(true);
	expect(mocks.prepareStartup).toHaveBeenCalledBefore(mocks.spawn);
	expect(mocks.initializeRepositories).not.toHaveBeenCalled();
	expect(mocks.startScheduler).not.toHaveBeenCalled();

	ready.resolve(true);
	await Promise.all([first, second]);
	expect(mocks.initializeRepositories).toHaveBeenCalledBefore(mocks.startScheduler);
	expect(mocks.spawn).toHaveBeenCalledOnce();
	expect(mocks.startScheduler).toHaveBeenCalledOnce();
	await firstHooks.mock.calls[0]![1]();
	expect(kill).not.toHaveBeenCalled();
	expect(state.getAgentRuntimeState()).toBe(original);
	await secondHooks.mock.calls[0]![1]();
	expect(mocks.stopController).toHaveBeenCalledOnce();
	expect(kill).toHaveBeenCalledOnce();
});

test("failed readiness releases the worker and controller before returning", async () => {
	mocks.waitForReady.mockResolvedValueOnce(false);
	await expect(acquireApplication()).rejects.toThrow("did not become ready");
	expect(mocks.prepareStartup).toHaveBeenCalledBefore(mocks.spawn);
	expect(mocks.initializeRepositories).not.toHaveBeenCalled();
	expect(mocks.startScheduler).not.toHaveBeenCalled();
	expect(kill).toHaveBeenCalledOnce();
	expect(mocks.stopListener).toHaveBeenCalledOnce();
	expect(mocks.stopController).toHaveBeenCalledOnce();
	expect(mocks.unmount).toHaveBeenCalledOnce();
});

test("partially activated jobs unwind before the live worker and a retry starts fresh", async () => {
	mocks.startScheduler.mockImplementationOnce(() => {
		throw new Error("schedule failed");
	});
	await expect(acquireApplication()).rejects.toThrow("schedule failed");

	expect(mocks.stopScheduler).toHaveBeenCalledBefore(kill);
	expect(kill).toHaveBeenCalledBefore(mocks.stopListener);
	expect(mocks.stopListener).toHaveBeenCalledBefore(mocks.stopController);
	expect(mocks.stopController).toHaveBeenCalledBefore(mocks.drainScheduler);
	expect(mocks.drainScheduler).toHaveBeenCalledBefore(mocks.unmount);
	expect(mocks.unmount).toHaveBeenCalledOnce();

	const retry = await acquireApplication();
	expect(mocks.spawn).toHaveBeenCalledTimes(2);
	await retry.release();
});

test("a late worker exit resumes volume cleanup without another startup", async () => {
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
	try {
		const app = await acquireApplication();
		const original = app.run(getAgentRuntimeState);
		const volumeHost = app.run(getVolumeHost);
		expect(getAgentRuntimeState()).toBe(original);
		expect(getVolumeHost).toThrow("Volume host is unavailable");

		const cleanup = vi.fn();
		mocks.unmount.mockImplementationOnce(async () => {
			cleanup(getAgentRuntimeState(), getVolumeHost());
			return undefined;
		});
		const child = mocks.spawn.mock.results[0]!.value;
		kill.mockImplementation((signal) => {
			if (signal === "SIGKILL") {
				setTimeout(() => {
					child.signalCode = signal;
					child.emit("exit", null, signal);
					child.emit("close", null, signal);
				}, 4_500);
			}
			return true;
		});

		const stopping = expect(app.release()).rejects.toThrow("termination was not confirmed after SIGKILL");
		await vi.advanceTimersByTimeAsync(10_000);
		await stopping;
		expect(mocks.stopController).toHaveBeenCalledOnce();
		expect(mocks.unmount).not.toHaveBeenCalled();
		expect(getAgentRuntimeState).toThrow("Agent runtime is unavailable");
		expect(getVolumeHost).toThrow("Volume host is unavailable");

		await vi.advanceTimersByTimeAsync(500);
		expect(cleanup).toHaveBeenCalledExactlyOnceWith(original, volumeHost);
		expect(mocks.spawn).toHaveBeenCalledOnce();
	} finally {
		vi.useRealTimers();
	}
});

test.each(["exit", "close"])("a timed-out worker blocks cleanup and replacement until %s", async (event) => {
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
	const cleanup = Promise.withResolvers<undefined>();
	mocks.unmount.mockReturnValueOnce(cleanup.promise);
	try {
		const app = await acquireApplication();
		const child = mocks.spawn.mock.results[0]!.value;
		kill.mockImplementation(() => true);
		const stopping = expect(app.release()).rejects.toThrow("termination was not confirmed after SIGKILL");
		const retry = acquireApplication();
		await vi.advanceTimersByTimeAsync(10_000);
		await stopping;
		expect(mocks.stopListener).toHaveBeenCalledOnce();
		expect(mocks.stopController).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(mocks.spawn).toHaveBeenCalledOnce();
		expect(mocks.unmount).not.toHaveBeenCalled();

		child.exitCode = 137;
		child.emit(event, 137, "SIGKILL");
		await vi.advanceTimersByTimeAsync(0);
		expect(mocks.unmount).toHaveBeenCalledOnce();
		expect(mocks.spawn).toHaveBeenCalledOnce();
		cleanup.resolve(undefined);
		const replacement = await retry;
		expect(mocks.spawn).toHaveBeenCalledTimes(2);
		await replacement.release();
	} finally {
		cleanup.resolve(undefined);
		vi.useRealTimers();
	}
});

test("failed deferred cleanup is retried before a replacement can start", async () => {
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
	try {
		const app = await acquireApplication();
		const child = mocks.spawn.mock.results[0]!.value;
		kill.mockImplementation(() => true);
		const stopping = expect(app.release()).rejects.toThrow("termination was not confirmed after SIGKILL");
		await vi.advanceTimersByTimeAsync(10_000);
		await stopping;

		mocks.unmount
			.mockRejectedValueOnce(new Error("cleanup failed"))
			.mockRejectedValueOnce(new Error("still unavailable"));
		child.exitCode = 137;
		child.emit("exit", 137, "SIGKILL");
		await vi.advanceTimersByTimeAsync(0);

		await expect(acquireApplication()).rejects.toThrow("still unavailable");
		expect(mocks.spawn).toHaveBeenCalledOnce();
		expect(mocks.prepareStartup).toHaveBeenCalledOnce();
		const replacement = await acquireApplication();
		expect(mocks.unmount).toHaveBeenCalledTimes(3);
		expect(mocks.spawn).toHaveBeenCalledTimes(2);
		await replacement.release();
	} finally {
		vi.useRealTimers();
	}
});

test("agent teardown precedes drain and a timed-out drain still gates cleanup and replacement", async () => {
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
	const work = Promise.withResolvers<undefined>();
	mocks.drainScheduler.mockReturnValueOnce(work.promise);
	try {
		const app = await acquireApplication();
		const closing = expect(app.release()).rejects.toThrow("Host cleanup is still pending");
		await vi.advanceTimersByTimeAsync(0);
		expect(mocks.stopScheduler).toHaveBeenCalledBefore(kill);
		expect(kill).toHaveBeenCalledBefore(mocks.stopController);
		expect(mocks.stopController).toHaveBeenCalledBefore(mocks.drainScheduler);
		await vi.advanceTimersByTimeAsync(30_000);
		await closing;

		const blocked = expect(acquireApplication()).rejects.toThrow("Host cleanup is still pending");
		await vi.advanceTimersByTimeAsync(30_000);
		await blocked;
		expect(mocks.unmount).not.toHaveBeenCalled();
		expect(mocks.spawn).toHaveBeenCalledOnce();

		const retry = acquireApplication();
		work.resolve(undefined);
		const replacement = await retry;
		expect(mocks.drainScheduler).toHaveBeenCalledOnce();
		expect(mocks.unmount).toHaveBeenCalledOnce();
		expect(mocks.spawn).toHaveBeenCalledTimes(2);
		await replacement.release();
	} finally {
		work.resolve(undefined);
		vi.useRealTimers();
	}
});
