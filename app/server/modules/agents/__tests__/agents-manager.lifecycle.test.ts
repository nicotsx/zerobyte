import { Effect } from "effect";
import { afterEach, expect, test, vi } from "vitest";
import { acquireApplication, getAgentRuntimeState } from "../../../runtime/application";
import { getAgentController } from "../agents-manager";
import { AgentConnections, agentConnectionsLayer } from "../controller/layer";
import { AgentState } from "../helpers/runtime-state";

const mocks = vi.hoisted(() => ({
	start: vi.fn(async () => undefined),
	stop: vi.fn(async () => undefined),
}));

vi.mock("../controller/registry", () => ({
	createAgentController: () => ({ start: Effect.promise(mocks.start), stop: Effect.promise(mocks.stop) }),
}));

afterEach(() => {
	vi.clearAllMocks();
});

test("a fresh runtime waits for the previous controller to finish closing", async () => {
	const stopping = Promise.withResolvers<undefined>();
	mocks.stop.mockReturnValueOnce(stopping.promise);
	const first = await acquireApplication(agentConnectionsLayer);
	const closing = first.release();
	const restarting = acquireApplication(agentConnectionsLayer);

	await vi.waitFor(() => expect(mocks.stop).toHaveBeenCalledOnce());
	expect(mocks.start).toHaveBeenCalledOnce();
	stopping.resolve(undefined);
	await closing;
	const second = await restarting;
	expect(second.runtime).not.toBe(first.runtime);
	expect(mocks.start).toHaveBeenCalledTimes(2);
	await second.release();
});

test("a failed start rejects its callers and allows a new application", async () => {
	mocks.start.mockRejectedValueOnce(new Error("start failed"));
	const attempts = [acquireApplication(agentConnectionsLayer), acquireApplication(agentConnectionsLayer)];
	await Promise.all(attempts.map((attempt) => expect(attempt).rejects.toThrow("start failed")));
	expect(mocks.start).toHaveBeenCalledOnce();

	const app = await acquireApplication(agentConnectionsLayer);
	expect(mocks.start).toHaveBeenCalledTimes(2);
	await app.release();
});

test("reloads share connections and active runs until the last owner closes", async () => {
	const first = await acquireApplication(agentConnectionsLayer);
	const agents = getAgentRuntimeState();
	agents.activeBackupScheduleIdsByJobId.set("job-1", 42);
	expect(first.runtime.runSync(AgentConnections)).toBe(getAgentController());
	expect(first.runtime.runSync(AgentState)).toBe(agents);

	vi.resetModules();
	const reloaded = await import("../../../runtime/application");
	const second = await reloaded.acquireApplication(agentConnectionsLayer);
	expect(second.runtime).toBe(first.runtime);
	expect(mocks.start).toHaveBeenCalledOnce();
	await Promise.all([first.release(), first.release()]);
	expect(mocks.stop).not.toHaveBeenCalled();
	expect(reloaded.getAgentRuntimeState()).toBe(agents);
	expect(reloaded.getAgentRuntimeState().activeBackupScheduleIdsByJobId.get("job-1")).toBe(42);

	await second.release();
	expect(mocks.stop).toHaveBeenCalledOnce();
	expect(getAgentRuntimeState().activeBackupScheduleIdsByJobId.size).toBe(0);
});

test("late Promise work cannot reach a replacement application's runs", async () => {
	const first = await acquireApplication(agentConnectionsLayer);
	const next = Promise.withResolvers<void>();
	const pending = first.run(async () => {
		await next.promise;
		getAgentRuntimeState().activeBackupScheduleIdsByJobId.delete("job-1");
	});

	await first.release();
	const second = await acquireApplication(agentConnectionsLayer);
	const state = second.runtime.runSync(AgentState);
	state.activeBackupScheduleIdsByJobId.set("job-1", 7);
	next.resolve();
	await pending;

	expect(state.activeBackupScheduleIdsByJobId.get("job-1")).toBe(7);
	await second.release();
});
