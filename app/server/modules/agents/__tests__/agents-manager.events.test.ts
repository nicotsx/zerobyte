import { Effect } from "effect";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { fromAny, fromPartial } from "@total-typescript/shoehorn";
import type { BackupRunPayload, RestoreRunPayload } from "@zerobyte/contracts/agent-protocol";
import type { AgentManagerEvent } from "../controller/registry";
import { useTestController } from "~/test/helpers/agent-lifecycle";
import { agentManager } from "../agents-manager";

const controllerMock = vi.hoisted(() => ({
	onEvent: null as null | ((event: AgentManagerEvent) => void),
	sendBackup: vi.fn(),
	cancelBackup: vi.fn(),
	sendRestore: vi.fn(),
	cancelRestore: vi.fn(),
	stop: vi.fn(),
}));

vi.mock("../controller/registry", async () => {
	return {
		createAgentController: vi.fn((onEvent: (event: AgentManagerEvent) => void) => {
			controllerMock.onEvent = onEvent;
			return {
				start: Effect.void,
				stop: Effect.sync(() => controllerMock.stop()),
				sendBackup: controllerMock.sendBackup,
				cancelBackup: controllerMock.cancelBackup,
				sendRestore: controllerMock.sendRestore,
				cancelRestore: controllerMock.cancelRestore,
			};
		}),
	};
});

const backupPayload = fromPartial<BackupRunPayload>({
	jobId: "job-1",
	scheduleId: "schedule-1",
});
const restorePayload = fromPartial<RestoreRunPayload>({
	restoreId: "restore-1",
});

beforeEach(useTestController);

afterEach(() => {
	controllerMock.onEvent = null;
	controllerMock.sendBackup.mockReset();
	controllerMock.cancelBackup.mockReset();
	controllerMock.sendRestore.mockReset();
	controllerMock.cancelRestore.mockReset();
	controllerMock.stop.mockReset();
	vi.restoreAllMocks();
});

test("backup progress is delivered to the running backup callback", async () => {
	controllerMock.sendBackup.mockImplementation(() => Effect.succeed(true));
	const onProgress = vi.fn();

	const resultPromise = agentManager.runBackup("local", {
		scheduleId: 42,
		payload: backupPayload,
		signal: new AbortController().signal,
		onProgress,
	});

	controllerMock.onEvent?.({
		type: "backup.progress",
		agentId: "local",
		agentName: "Local Agent",
		payload: fromAny({
			jobId: "job-1",
			scheduleId: "schedule-1",
			progress: { percentDone: 0.5 },
		}),
	});
	controllerMock.onEvent?.({
		type: "backup.completed",
		agentId: "local",
		agentName: "Local Agent",
		payload: { jobId: "job-1", scheduleId: "schedule-1", exitCode: 0, result: null },
	});

	await expect(resultPromise).resolves.toEqual({
		status: "completed",
		exitCode: 0,
		result: null,
		warningDetails: null,
	});
	expect(onProgress).toHaveBeenCalledWith({ percentDone: 0.5 });
});

test("backup events from agents that do not own the active run are ignored", async () => {
	controllerMock.sendBackup.mockImplementation(() => Effect.succeed(true));

	const resultPromise = agentManager.runBackup("local", {
		scheduleId: 42,
		payload: backupPayload,
		signal: new AbortController().signal,
		onProgress: vi.fn(),
	});

	controllerMock.onEvent?.({
		type: "backup.completed",
		agentId: "remote",
		agentName: "Remote Agent",
		payload: { jobId: "job-1", scheduleId: "schedule-1", exitCode: 0, result: null },
	});
	controllerMock.onEvent?.({
		type: "backup.completed",
		agentId: "local",
		agentName: "Local Agent",
		payload: { jobId: "job-1", scheduleId: "schedule-1", exitCode: 0, result: null },
	});

	await expect(resultPromise).resolves.toEqual({
		status: "completed",
		exitCode: 0,
		result: null,
		warningDetails: null,
	});
});

test("backup failed and cancelled events resolve the matching running backup", async () => {
	controllerMock.sendBackup.mockImplementation(() => Effect.succeed(true));

	const failedPromise = agentManager.runBackup("local", {
		scheduleId: 42,
		payload: backupPayload,
		signal: new AbortController().signal,
		onProgress: vi.fn(),
	});
	controllerMock.onEvent?.({
		type: "backup.failed",
		agentId: "local",
		agentName: "Local Agent",
		payload: {
			jobId: "job-1",
			scheduleId: "schedule-1",
			error: "failed",
			errorDetails: "restic failed",
		},
	});
	await expect(failedPromise).resolves.toEqual({ status: "failed", error: "restic failed" });

	const cancelledPromise = agentManager.runBackup("local", {
		scheduleId: 43,
		payload: fromPartial<BackupRunPayload>({ jobId: "job-2", scheduleId: "schedule-2" }),
		signal: new AbortController().signal,
		onProgress: vi.fn(),
	});
	controllerMock.onEvent?.({
		type: "backup.cancelled",
		agentId: "local",
		agentName: "Local Agent",
		payload: { jobId: "job-2", scheduleId: "schedule-2", message: "cancelled remotely" },
	});
	await expect(cancelledPromise).resolves.toEqual({
		status: "cancelled",
		message: "cancelled remotely",
	});
});

test.each([false, true])("only classifies a busy refusal before execution (started: %s)", async (started) => {
	controllerMock.sendBackup.mockReturnValue(Effect.succeed(true));
	const result = agentManager.runBackup("remote", {
		scheduleId: 42,
		payload: backupPayload,
		signal: new AbortController().signal,
		onProgress: vi.fn(),
	});
	const agent = { agentId: "remote", agentName: "Remote Agent" };
	const job = { jobId: "job-1", scheduleId: "schedule-1" };
	if (started) controllerMock.onEvent?.({ ...agent, type: "backup.started", payload: job });
	const error = "The previous run of this backup is still finishing. Try again shortly.";
	controllerMock.onEvent?.({ ...agent, type: "backup.failed", payload: { ...job, error } });
	await expect(result).resolves.toEqual({ status: started ? "failed" : "busy", error });
});

test("agent disconnect cancels only backups owned by that agent", async () => {
	controllerMock.sendBackup.mockImplementation(() => Effect.succeed(true));

	const localPromise = agentManager.runBackup("local", {
		scheduleId: 42,
		payload: backupPayload,
		signal: new AbortController().signal,
		onProgress: vi.fn(),
	});
	const remotePromise = agentManager.runBackup("remote", {
		scheduleId: 43,
		payload: fromPartial<BackupRunPayload>({ jobId: "job-2", scheduleId: "schedule-2" }),
		signal: new AbortController().signal,
		onProgress: vi.fn(),
	});

	controllerMock.onEvent?.({
		type: "agent.disconnected",
		agentId: "local",
		agentName: "Local Agent",
	});
	controllerMock.onEvent?.({
		type: "backup.completed",
		agentId: "remote",
		agentName: "Remote Agent",
		payload: { jobId: "job-2", scheduleId: "schedule-2", exitCode: 0, result: null },
	});

	await expect(localPromise).resolves.toEqual({
		status: "cancelled",
		message: "The connection to the backup agent was lost. Restart the backup to ensure it completes.",
	});
	await expect(remotePromise).resolves.toEqual({
		status: "completed",
		exitCode: 0,
		result: null,
		warningDetails: null,
	});
});

test("conflicting backup registrations leave the original run intact and release both IDs on completion", async () => {
	controllerMock.sendBackup.mockReturnValue(Effect.succeed(true));
	const start = (scheduleId: number, jobId: string) =>
		agentManager.runBackup("local", {
			scheduleId,
			payload: { ...backupPayload, jobId },
			signal: new AbortController().signal,
			onProgress: vi.fn(),
		});
	const finish = () =>
		controllerMock.onEvent?.({
			type: "backup.completed",
			agentId: "local",
			agentName: "Local Agent",
			payload: { jobId: "job-1", scheduleId: "schedule-1", exitCode: 0, result: null },
		});

	const original = start(42, "job-1");
	await expect(start(42, "job-2")).rejects.toThrow("Backup already active");
	await expect(start(43, "job-1")).rejects.toThrow("Backup already active");
	expect(controllerMock.sendBackup).toHaveBeenCalledOnce();
	finish();
	await expect(original).resolves.toMatchObject({ status: "completed" });

	const replacement = start(42, "job-1");
	finish();
	await expect(replacement).resolves.toMatchObject({ status: "completed" });
});

test("runBackup returns unavailable and clears the active run when the command cannot be sent", async () => {
	controllerMock.sendBackup.mockImplementation(() => Effect.succeed(false));

	const result = await agentManager.runBackup("local", {
		scheduleId: 42,
		payload: backupPayload,
		signal: new AbortController().signal,
		onProgress: vi.fn(),
	});

	expect(result).toEqual({
		status: "unavailable",
		error: new Error("Failed to send backup command to agent local"),
	});
	await expect(agentManager.cancelBackup("local", 42)).resolves.toBe(false);
});

test("runBackup rejects before sending when the abort signal is already aborted", async () => {
	controllerMock.sendBackup.mockImplementation(() => Effect.succeed(true));
	const abortController = new AbortController();
	abortController.abort(new Error("cancelled before send"));

	await expect(
		agentManager.runBackup("local", {
			scheduleId: 42,
			payload: backupPayload,
			signal: abortController.signal,
			onProgress: vi.fn(),
		}),
	).rejects.toThrow("cancelled before send");
	expect(controllerMock.sendBackup).not.toHaveBeenCalled();
});

test("runBackup waits for a terminal event when cancellation cannot be sent after abort", async () => {
	const abortController = new AbortController();
	controllerMock.sendBackup.mockImplementation(() =>
		Effect.promise(async () => {
			abortController.abort();
			return true;
		}),
	);
	controllerMock.cancelBackup.mockImplementation(() => Effect.succeed(false));

	const resultPromise = agentManager.runBackup("local", {
		scheduleId: 42,
		payload: backupPayload,
		signal: abortController.signal,
		onProgress: vi.fn(),
	});

	await vi.waitFor(() => {
		expect(controllerMock.cancelBackup).toHaveBeenCalledWith("local", {
			jobId: "job-1",
			scheduleId: "schedule-1",
		});
	});

	let settled = false;
	void resultPromise.finally(() => {
		settled = true;
	});
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
	expect(settled).toBe(false);

	controllerMock.onEvent?.({
		type: "backup.cancelled",
		agentId: "local",
		agentName: "Local Agent",
		payload: { jobId: "job-1", scheduleId: "schedule-1", message: "cancelled remotely" },
	});

	await expect(resultPromise).resolves.toEqual({ status: "cancelled" });
});

test("runBackup waits for a terminal event when cancellation transport rejects after abort", async () => {
	const abortController = new AbortController();
	controllerMock.sendBackup.mockImplementation(() => Effect.succeed(true));
	controllerMock.cancelBackup.mockImplementation(() => Effect.die(new Error("transport failed")));

	const resultPromise = agentManager.runBackup("remote", {
		scheduleId: 42,
		payload: backupPayload,
		signal: abortController.signal,
		onProgress: vi.fn(),
	});
	abortController.abort();

	await vi.waitFor(() => {
		expect(controllerMock.cancelBackup).toHaveBeenCalledWith("remote", {
			jobId: "job-1",
			scheduleId: "schedule-1",
		});
	});

	let settled = false;
	void resultPromise.finally(() => {
		settled = true;
	});
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
	expect(settled).toBe(false);

	controllerMock.onEvent?.({
		type: "backup.completed",
		agentId: "remote",
		agentName: "Remote Agent",
		payload: { jobId: "job-1", scheduleId: "schedule-1", exitCode: 0, result: null },
	});

	await expect(resultPromise).resolves.toEqual({
		status: "completed",
		exitCode: 0,
		result: null,
		warningDetails: null,
	});
});

test("startRestore waits for agent confirmation when restore cancellation cannot be dispatched", async () => {
	controllerMock.sendRestore.mockImplementation(() => Effect.succeed(true));
	controllerMock.cancelRestore.mockImplementation(() => Effect.succeed(false));
	const abortController = new AbortController();

	const started = await agentManager.startRestore("local", {
		payload: restorePayload,
		signal: abortController.signal,
		onProgress: vi.fn(),
	});
	if (started.status !== "started") {
		throw new Error("Expected restore to start");
	}

	let settled = false;
	void started.result.finally(() => {
		settled = true;
	});
	abortController.abort();

	await vi.waitFor(() => {
		expect(controllerMock.cancelRestore).toHaveBeenCalledWith("local", { restoreId: "restore-1" });
	});
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
	expect(settled).toBe(false);

	controllerMock.onEvent?.({
		type: "restore.cancelled",
		agentId: "local",
		agentName: "Local Agent",
		payload: {
			restoreId: "restore-1",
			organizationId: "org-1",
			repositoryId: "repo-1",
			snapshotId: "snapshot-1",
			message: "Restore was cancelled",
		},
	});

	await expect(started.result).resolves.toEqual({ status: "cancelled" });
});

test("restore events are delivered to the running restore callbacks", async () => {
	controllerMock.sendRestore.mockImplementation(() => Effect.succeed(true));
	const onProgress = vi.fn();

	const started = await agentManager.startRestore("local", {
		payload: restorePayload,
		signal: new AbortController().signal,
		onProgress,
	});
	if (started.status !== "started") {
		throw new Error("Expected restore to start");
	}

	controllerMock.onEvent?.({
		type: "restore.started",
		agentId: "local",
		agentName: "Local Agent",
		payload: {
			restoreId: "restore-1",
			organizationId: "org-1",
			repositoryId: "repo-1",
			snapshotId: "snapshot-1",
		},
	});
	controllerMock.onEvent?.({
		type: "restore.progress",
		agentId: "local",
		agentName: "Local Agent",
		payload: fromAny({ restoreId: "restore-1", progress: { percent_done: 0.5 } }),
	});
	controllerMock.onEvent?.({
		type: "restore.completed",
		agentId: "local",
		agentName: "Local Agent",
		payload: {
			restoreId: "restore-1",
			organizationId: "org-1",
			repositoryId: "repo-1",
			snapshotId: "snapshot-1",
			result: { message_type: "summary", files_restored: 2, files_skipped: 1 },
		},
	});

	await expect(started.result).resolves.toEqual({
		status: "completed",
		result: { message_type: "summary", files_restored: 2, files_skipped: 1 },
	});
	expect(onProgress).toHaveBeenCalledWith({ percent_done: 0.5 });
});

test("agent disconnect cancels only restores owned by that agent", async () => {
	controllerMock.sendRestore.mockImplementation(() => Effect.succeed(true));

	const localStarted = await agentManager.startRestore("local", {
		payload: restorePayload,
		signal: new AbortController().signal,
		onProgress: vi.fn(),
	});
	const remoteStarted = await agentManager.startRestore("remote", {
		payload: fromPartial<RestoreRunPayload>({ restoreId: "restore-2" }),
		signal: new AbortController().signal,
		onProgress: vi.fn(),
	});
	if (localStarted.status !== "started" || remoteStarted.status !== "started") {
		throw new Error("Expected restores to start");
	}

	controllerMock.onEvent?.({
		type: "agent.disconnected",
		agentId: "local",
		agentName: "Local Agent",
	});
	controllerMock.onEvent?.({
		type: "restore.completed",
		agentId: "remote",
		agentName: "Remote Agent",
		payload: {
			restoreId: "restore-2",
			organizationId: "org-1",
			repositoryId: "repo-1",
			snapshotId: "snapshot-1",
			result: { message_type: "summary", files_restored: 1, files_skipped: 0 },
		},
	});

	await expect(localStarted.result).resolves.toEqual({
		status: "cancelled",
		message: "The connection to the restore agent was lost. Restart the restore to ensure it completes.",
	});
	await expect(remoteStarted.result).resolves.toEqual({
		status: "completed",
		result: { message_type: "summary", files_restored: 1, files_skipped: 0 },
	});
});

test("late completion of a cancelled job cannot finish its replacement on the same schedule", async () => {
	controllerMock.sendBackup.mockImplementation(() => Effect.succeed(true));
	const start = (jobId: string) =>
		agentManager.runBackup("local", {
			scheduleId: 42,
			payload: { ...backupPayload, jobId },
			signal: new AbortController().signal,
			onProgress: vi.fn(),
		});
	const agent = { agentId: "local", agentName: "Local Agent" };
	const first = start("first");
	controllerMock.onEvent?.({
		...agent,
		type: "backup.cancelled",
		payload: { jobId: "first", scheduleId: "schedule-1", message: "cancelled" },
	});
	await expect(first).resolves.toMatchObject({ status: "cancelled" });

	const second = start("second");
	controllerMock.onEvent?.({
		...agent,
		type: "backup.completed",
		payload: { jobId: "first", scheduleId: "schedule-1", exitCode: 0, result: null },
	});
	controllerMock.onEvent?.({
		...agent,
		type: "backup.failed",
		payload: { jobId: "second", scheduleId: "schedule-1", error: "second failed" },
	});
	await expect(second).resolves.toMatchObject({ status: "failed", error: "second failed" });
});
