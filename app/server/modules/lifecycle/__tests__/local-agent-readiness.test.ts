import { EventEmitter } from "node:events";
import { fromPartial } from "@total-typescript/shoehorn";
import { Effect } from "effect";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { acquireApplication } from "../../../runtime/application";
import { applicationLayer } from "../bootstrap";

const mocks = vi.hoisted(() => ({
	spawn: vi.fn(),
	waitForReady: vi.fn(async () => true),
	stopController: vi.fn(),
	stopListener: vi.fn(async () => undefined),
	prepareStartup: vi.fn(async () => undefined),
	activateScheduledJobs: vi.fn(async () => undefined),
	stopScheduler: vi.fn(async () => undefined),
	unmount: vi.fn(async () => undefined),
}));

vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
vi.mock("../../../core/scheduler", () => ({
	Scheduler: class {
		stop = mocks.stopScheduler;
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
vi.mock("../startup", () => ({
	prepareStartup: mocks.prepareStartup,
	activateScheduledJobs: mocks.activateScheduledJobs,
}));
vi.mock("../shutdown", () => ({ unmountLocalVolumes: mocks.unmount }));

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
	const first = acquireApplication(applicationLayer);
	await vi.waitFor(() => expect(mocks.waitForReady).toHaveBeenCalledOnce());

	vi.resetModules();
	const reloaded = await import("../../../runtime/application");
	const second = reloaded.acquireApplication((await import("../bootstrap")).applicationLayer);
	expect(mocks.prepareStartup).toHaveBeenCalledOnce();
	expect(mocks.activateScheduledJobs).not.toHaveBeenCalled();

	ready.resolve(true);
	const [a, b] = await Promise.all([first, second]);
	expect(mocks.spawn).toHaveBeenCalledOnce();
	expect(mocks.activateScheduledJobs).toHaveBeenCalledOnce();
	await a.release();
	expect(kill).not.toHaveBeenCalled();
	await b.release();
	expect(kill).toHaveBeenCalledOnce();
});

test("failed readiness releases the worker and controller before returning", async () => {
	mocks.waitForReady.mockResolvedValueOnce(false);
	await expect(acquireApplication(applicationLayer)).rejects.toThrow("did not become ready");
	expect(mocks.activateScheduledJobs).not.toHaveBeenCalled();
	expect(kill).toHaveBeenCalledOnce();
	expect(mocks.stopListener).toHaveBeenCalledOnce();
	expect(mocks.stopController).toHaveBeenCalledOnce();
	expect(mocks.unmount).toHaveBeenCalledOnce();
});

test("partially activated jobs unwind before the live worker and a retry starts fresh", async () => {
	mocks.activateScheduledJobs.mockRejectedValueOnce(new Error("schedule failed"));
	await expect(acquireApplication(applicationLayer)).rejects.toThrow("schedule failed");

	expect(mocks.stopScheduler).toHaveBeenCalledBefore(kill);
	expect(kill).toHaveBeenCalledBefore(mocks.stopListener);
	expect(mocks.stopListener).toHaveBeenCalledBefore(mocks.stopController);
	expect(mocks.stopController).toHaveBeenCalledBefore(mocks.unmount);
	expect(mocks.unmount).toHaveBeenCalledOnce();

	const retry = await acquireApplication(applicationLayer);
	expect(mocks.spawn).toHaveBeenCalledTimes(2);
	await retry.release();
});
