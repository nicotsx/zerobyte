import { useTestController } from "~/test/helpers/agent-lifecycle";
import { Effect } from "effect";
import { getAgentRuntimeState } from "~/server/modules/agents/helpers/runtime-state";
import { beforeEach, afterEach, expect, test, vi } from "vitest";
import waitForExpect from "wait-for-expect";
import { fromPartial } from "@total-typescript/shoehorn";
import { agentManager } from "../agents-manager";
import type {
	BackupRunPayload,
	FilesystemCommand,
	FilesystemCommandResponsePayload,
} from "@zerobyte/contracts/agent-protocol";

beforeEach(useTestController);

afterEach(() => {
	vi.restoreAllMocks();
});

test("cancelBackup retains a running backup when the cancel command cannot be delivered", async () => {
	const { controller } = getAgentRuntimeState();
	const sendBackup = vi.spyOn(controller, "sendBackup").mockReturnValue(Effect.succeed(true));
	const cancelBackup = vi.spyOn(controller, "cancelBackup").mockReturnValue(Effect.succeed(false));

	void agentManager.runBackup("local", {
		scheduleId: 42,
		payload: fromPartial<BackupRunPayload>({
			jobId: "job-1",
			scheduleId: "schedule-1",
		}),
		signal: new AbortController().signal,
		onProgress: vi.fn(),
	});

	await waitForExpect(() => {
		expect(sendBackup).toHaveBeenCalledTimes(1);
	});

	await expect(agentManager.cancelBackup("local", 42)).resolves.toBe(false);
	expect(cancelBackup).toHaveBeenCalledWith("local", {
		jobId: "job-1",
		scheduleId: "schedule-1",
	});
});

test("runFilesystemCommand sends the command to the selected agent", async () => {
	const runFilesystemCommand = vi.spyOn(getAgentRuntimeState().controller, "runFilesystemCommand").mockReturnValue(
		Effect.succeed({
			commandId: "command-1",
			status: "success",
			command: { name: "filesystem.statfs", result: { total: 1, used: 0, free: 1 } },
		} satisfies FilesystemCommandResponsePayload),
	);

	const command = fromPartial<FilesystemCommand>({
		name: "filesystem.statfs",
		source: { rootId: "root", relativePath: "" },
	});

	await expect(Effect.runPromise(agentManager.runFilesystemCommand("agent-1", "org-1", command))).resolves.toEqual({
		name: "filesystem.statfs",
		result: { total: 1, used: 0, free: 1 },
	});
	expect(runFilesystemCommand).toHaveBeenCalledWith("agent-1", "org-1", command);
});

test("runFilesystemCommand rejects a response for a different operation", async () => {
	vi.spyOn(getAgentRuntimeState().controller, "runFilesystemCommand").mockReturnValue(
		Effect.succeed({
			commandId: "command-1",
			status: "success",
			command: { name: "filesystem.browse", result: { directories: [], path: "" } },
		}),
	);

	await expect(
		Effect.runPromise(
			agentManager.runFilesystemCommand("agent-1", "org-1", {
				name: "filesystem.statfs",
				source: { rootId: "root", relativePath: "" },
			}),
		),
	).rejects.toThrow("Unexpected agent response for filesystem.statfs");
});

test("runFilesystemCommand fails when the selected agent is unavailable", async () => {
	const command = fromPartial<FilesystemCommand>({
		name: "filesystem.statfs",
		source: { rootId: "root", relativePath: "" },
	});

	await expect(Effect.runPromise(agentManager.runFilesystemCommand("agent-1", "org-1", command))).rejects.toThrow(
		"Failed to send filesystem command filesystem.statfs to agent agent-1",
	);
});
