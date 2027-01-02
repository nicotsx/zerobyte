import { useBareDeployment } from "~/test/helpers/application-context";
import { Effect } from "effect";
import { afterEach, expect, test, vi } from "vitest";
import { ExecutionPlanner, getExecutionPlanner } from "../../../execution/planner";
import { createApplicationHost } from "../../../runtime/application";
import { fromPartial } from "@total-typescript/shoehorn";
import { agentManager, getAgentController } from "../agents-manager";
import { testAgentConnectionsLayer } from "~/test/helpers/agent-lifecycle";
import { AgentState, getAgentRuntimeState } from "../helpers/runtime-state";

useBareDeployment();

const mocks = vi.hoisted(() => ({
	start: vi.fn(async () => undefined),
	stop: vi.fn(async () => undefined),
}));

vi.mock("../controller/registry", () => ({
	createAgentController: () => ({
		start: Effect.promise(mocks.start),
		stop: Effect.promise(mocks.stop),
		sendBackup: () => Effect.succeed(true),
		cancelBackup: vi.fn(() => Effect.succeed(true)),
	}),
}));

const host = createApplicationHost(testAgentConnectionsLayer);
const backup = { agentId: "local", scheduleId: 42, jobId: "job-1", scheduleShortId: "schedule-1", onProgress: vi.fn() };

afterEach(() => {
	vi.clearAllMocks();
});

test("a fresh runtime waits for the previous controller to finish closing", async () => {
	const stopping = Promise.withResolvers<undefined>();
	mocks.stop.mockReturnValueOnce(stopping.promise);
	const first = await host.acquire();
	const closing = first.release();
	const restarting = host.acquire();

	await vi.waitFor(() => expect(mocks.stop).toHaveBeenCalledOnce());
	expect(mocks.start).toHaveBeenCalledOnce();
	stopping.resolve(undefined);
	await closing;
	const second = await restarting;
	expect(second.run(getAgentController)).not.toBe(first.run(getAgentController));
	expect(mocks.start).toHaveBeenCalledTimes(2);
	await second.release();
});

test("a failed start rejects its callers and allows a new application", async () => {
	mocks.start.mockRejectedValueOnce(new Error("start failed"));
	const attempts = [host.acquire(), host.acquire()];
	await Promise.all(attempts.map((attempt) => expect(attempt).rejects.toThrow("start failed")));
	expect(mocks.start).toHaveBeenCalledOnce();

	const app = await host.acquire();
	expect(mocks.start).toHaveBeenCalledTimes(2);
	await app.release();
});

test("reloads share connections and active runs until the last owner closes", async () => {
	const first = await host.acquire();
	const agents = getAgentRuntimeState();
	void agents.registerBackup(backup);
	expect(first.run(getAgentController)).toBe(agents.controller);
	expect(await first.runPromise(AgentState)).toBe(agents);

	vi.resetModules();
	const reloaded = await import("../helpers/runtime-state");
	const reloadedPlanner = await import("../../../execution/planner");
	expect(reloadedPlanner.getExecutionPlanner()).toBe(await first.runPromise(ExecutionPlanner));
	const second = await host.acquire();
	expect(await second.runPromise(AgentState)).toBe(agents);
	expect(mocks.start).toHaveBeenCalledOnce();
	await Promise.all([first.release(), first.release()]);
	expect(mocks.stop).not.toHaveBeenCalled();
	expect(reloaded.getAgentRuntimeState()).toBe(agents);
	expect(getExecutionPlanner()).toBe(await second.runPromise(ExecutionPlanner));
	expect(reloaded.getAgentRuntimeState().hasActiveBackup("local")).toBe(true);

	await second.release();
	expect(mocks.stop).toHaveBeenCalledOnce();
	expect(getAgentRuntimeState).toThrow("Agent runtime is unavailable");
	expect(reloadedPlanner.getExecutionPlanner).toThrow("ExecutionPlanner");
});

test("late Promise work cannot reach a replacement application's runs", async () => {
	const first = await host.acquire();
	void first.run(getAgentRuntimeState).registerBackup(backup);
	const next = Promise.withResolvers<void>();
	const pending = first.run(async () => {
		await next.promise;
		getAgentRuntimeState().clearActiveBackupRun(backup.jobId);
	});

	await first.release();
	const second = await host.acquire();
	const state = await second.runPromise(AgentState);
	void state.registerBackup(backup);
	next.resolve();
	await pending;

	expect(state.hasActiveBackup("local")).toBe(true);
	await second.release();
});

test("Promise callbacks started by an Effect keep their original agent state after disposal", async () => {
	const first = await host.acquire();
	const original = await first.runPromise(AgentState);
	const started = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const observed = Promise.withResolvers<AgentState["Service"]>();
	const pending = first
		.runPromise(
			Effect.promise(async () => {
				started.resolve();
				await resume.promise;
				observed.resolve(getAgentRuntimeState());
			}),
		)
		.catch(() => undefined);
	await started.promise;
	await first.release();
	const second = await host.acquire();
	try {
		resume.resolve();
		await pending;
		expect(await observed.promise).toBe(original);
		expect(getAgentRuntimeState()).not.toBe(original);
	} finally {
		await second.release();
	}
});

test("late cancellations and disconnect events affect only the controller that dispatched the job", async () => {
	const start = (signal: AbortSignal) =>
		agentManager.runBackup("local", {
			scheduleId: 42,
			payload: fromPartial({ jobId: "job-1", scheduleId: "schedule-1" }),
			signal,
			onProgress: vi.fn(),
		});
	const disconnected = { type: "agent.disconnected", agentId: "local", agentName: "Local" } as const;
	const first = await host.acquire();
	const original = await first.runPromise(AgentState);
	const abort = new AbortController();
	const oldRun = start(abort.signal);
	await first.release();

	const second = await host.acquire();
	const replacement = await second.runPromise(AgentState);
	const newRun = start(new AbortController().signal);
	try {
		abort.abort();
		expect(original.controller.cancelBackup).toHaveBeenCalledOnce();
		expect(replacement.controller.cancelBackup).not.toHaveBeenCalled();
		original.handleAgentManagerEvent(disconnected);
		await expect(oldRun).resolves.toMatchObject({ status: "cancelled" });
		expect(replacement.hasActiveBackup("local")).toBe(true);
	} finally {
		replacement.handleAgentManagerEvent(disconnected);
		await newRun;
		await second.release();
	}
});

test("a separate host cannot silently borrow an already active controller", async () => {
	const app = await host.acquire();
	try {
		const other = createApplicationHost(testAgentConnectionsLayer);
		await expect(other.acquire()).rejects.toThrow("An agent runtime is already active");
		expect(getAgentRuntimeState()).toBe(await app.runPromise(AgentState));
		expect(mocks.start).toHaveBeenCalledOnce();
		expect(mocks.stop).not.toHaveBeenCalled();
	} finally {
		await app.release();
	}
});
