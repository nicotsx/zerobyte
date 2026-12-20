import { builtinRepositories, remoteRepositories } from "../../repository-access";
import * as fs from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { afterAll, afterEach, expect, test, vi } from "vitest";
import waitForExpect from "wait-for-expect";
import { fromPartial } from "@total-typescript/shoehorn";
import {
	createAgentMessage,
	decodeResticFailure,
	parseAgentMessage,
	RESTIC_COMMAND_RESULT_CHUNK_SIZE,
	type ResticCommandPayload,
} from "@zerobyte/contracts/agent-protocol";
import * as node from "@zerobyte/core/node";
import * as resticServer from "@zerobyte/core/restic/server";
import { ResticError } from "@zerobyte/core/restic/server";
import { handleResticCancelCommand } from "../restic-cancel";
import { handleResticCommand } from "../restic-command";
import { handleResticResultAckCommand } from "../restic-result-ack";
import type { ControllerCommandContext, RunningJob } from "../../context";
import { createTrustedRootRegistry } from "../../trusted-roots";
import { resticDeps } from "../../restic/deps";

const trustedRootPath = fs.mkdtempSync(path.join(process.cwd(), "restic-command-trusted-root-"));
const outsidePath = path.join(process.cwd(), "restic-command-outside");
fs.symlinkSync(".", path.join(trustedRootPath, "alias"), "dir");

afterAll(() => {
	fs.rmSync(trustedRootPath, { recursive: true, force: true });
});

afterEach(() => {
	vi.restoreAllMocks();
});

const createRunPayload = (overrides: Partial<ResticCommandPayload> = {}) =>
	fromPartial<ResticCommandPayload>({
		commandId: "command-1",
		organizationId: "org-1",
		repositoryConfig: { backend: "local", trustedRootId: "repositories", path: "repository" },
		runtime: { password: "password" },
		command: { name: "restic.stats" },
		...overrides,
	});

const createContext = ({ ackChunks = true } = {}) => {
	const outboundMessages: string[] = [];
	const runningJobs = new Map<string, RunningJob>();

	const context: ControllerCommandContext = {
		trustedRoots: createTrustedRootRegistry({
			roots: [
				{
					id: "repositories",
					label: "Repositories",
					path: trustedRootPath,
					allowBackup: true,
					allowRepository: true,
				},
			],
		}),
		resticDeps,
		getRunningJob: (jobId) => Effect.succeed(runningJobs.get(jobId)),
		repositories: remoteRepositories,
		startJob: (id, job, run) =>
			Effect.gen(function* () {
				runningJobs.set(id, job);
				yield* Effect.forkChild(run.pipe(Effect.ensuring(Effect.sync(() => runningJobs.delete(id)))));
			}),
		send: (message) =>
			Effect.gen(function* () {
				outboundMessages.push(createAgentMessage(message.type, message.payload));

				if (ackChunks && message.type === "restic.commandResult" && message.payload.status === "chunk") {
					yield* handleResticResultAckCommand(context, { commandId: message.payload.commandId });
				}
			}),
	};

	const messages = () => outboundMessages.map((message) => parseAgentMessage(message));
	const resultPayloads = () =>
		messages().flatMap((message) =>
			message?.success && message.data.type === "restic.commandResult" ? [message.data.payload] : [],
		);
	return { context, runningJobs, resultPayloads };
};

const runCommand = (
	payload: ResticCommandPayload,
	context: ControllerCommandContext,
	runningJobs: Map<string, RunningJob>,
) =>
	Effect.runPromise(
		Effect.gen(function* () {
			yield* handleResticCommand(context, payload);
			yield* Effect.promise(() =>
				waitForExpect(() => {
					expect(runningJobs.has(payload.commandId)).toBe(false);
				}),
			);
		}),
	);

const reassemble = (payloads: Array<{ status: string; data?: string }>) => {
	const terminal = payloads.at(-1);
	const chunks = payloads.slice(0, -1).map((payload) => payload.data ?? "");
	return JSON.parse(chunks.join("") + (terminal?.data ?? ""));
};

test.each([0, 1])(
	"returns two chunks plus %i extra characters with the last piece in the success frame",
	async (extra) => {
		const length = 2 * RESTIC_COMMAND_RESULT_CHUNK_SIZE + extra;
		const result = { data: "x".repeat(length - JSON.stringify({ data: "" }).length) };
		vi.spyOn(resticServer, "createRestic").mockReturnValue(fromPartial({ stats: () => Effect.succeed(result) }));
		const payload = createRunPayload();
		const { context, runningJobs, resultPayloads } = createContext();

		await runCommand(payload, context, runningJobs);

		const payloads = resultPayloads();
		expect(payloads.map(({ status }) => status)).toEqual(
			extra ? ["chunk", "chunk", "success"] : ["chunk", "success"],
		);
		expect(payloads.every((resultPayload) => resultPayload.commandId === payload.commandId)).toBe(true);
		expect(
			payloads
				.slice(0, -1)
				.every(
					(resultPayload) =>
						resultPayload.status === "chunk" &&
						resultPayload.data.length === RESTIC_COMMAND_RESULT_CHUNK_SIZE,
				),
		).toBe(true);
		expect(reassemble(payloads)).toEqual(result);
	},
);

test("keeps surrogate pairs intact across chunk boundaries", async () => {
	// JSON text starts with `{"data":"` (9 characters), so this places a surrogate pair straddling the first boundary.
	const result = { data: "a".repeat(RESTIC_COMMAND_RESULT_CHUNK_SIZE - 10) + "😀" + "a".repeat(10) };
	vi.spyOn(resticServer, "createRestic").mockReturnValue(fromPartial({ stats: () => Effect.succeed(result) }));
	const payload = createRunPayload();
	const { context, runningJobs, resultPayloads } = createContext();

	await runCommand(payload, context, runningJobs);

	const payloads = resultPayloads();
	for (const resultPayload of payloads) {
		const data = "data" in resultPayload ? resultPayload.data : "";
		expect(new TextDecoder().decode(new TextEncoder().encode(data))).toBe(data);
	}
	expect(reassemble(payloads)).toEqual(result);
});

test("built-in delete failures preserve bounded, redacted diagnostics across the wire", async () => {
	const detail = "Fatal: unexpected HTTP response (403): https://alice:secret@example.com password=abc";
	vi.spyOn(resticServer, "createRestic").mockReturnValue(
		fromPartial({ deleteSnapshots: () => Effect.fail(new ResticError(1, detail + " ".repeat(5000))) }),
	);
	const { context, runningJobs, resultPayloads } = createContext();
	context.repositories = builtinRepositories;
	const payload = createRunPayload({
		repositoryConfig: { backend: "local", path: "/repository" },
		command: { name: "restic.deleteSnapshots", snapshotIds: ["snap123"] },
	});
	await runCommand(payload, context, runningJobs);
	const [response] = resultPayloads();
	if (response?.status !== "error") throw new Error("Expected delete failure");
	expect(response.details).toHaveLength(4096);
	expect(response.details).not.toContain("secret");
	expect(response.details).not.toContain("abc");
	expect(decodeResticFailure(response)).toMatchObject({
		name: "ResticError",
		code: 1,
		details: expect.stringContaining("Fatal: unexpected HTTP response (403)"),
	});
});

test("maps restic failures to an error carrying the exit code without raw details", async () => {
	vi.spyOn(resticServer, "createRestic").mockReturnValue(
		fromPartial({ stats: () => Effect.fail(new ResticError(12, "wrong key")) }),
	);
	const payload = createRunPayload();
	const { context, runningJobs, resultPayloads } = createContext();

	await runCommand(payload, context, runningJobs);

	expect(resultPayloads()).toEqual([
		expect.objectContaining({
			commandId: payload.commandId,
			status: "error",
			error: expect.stringContaining("Wrong repository password"),
			resticExitCode: 12,
		}),
	]);
});

test("reports non-restic failures as a plain error without an exit code", async () => {
	vi.spyOn(resticServer, "createRestic").mockReturnValue(
		fromPartial({ stats: () => Effect.fail(new Error("disk is gone")) }),
	);
	const payload = createRunPayload();
	const { context, runningJobs, resultPayloads } = createContext();

	await runCommand(payload, context, runningJobs);

	expect(resultPayloads()).toEqual([
		{ commandId: payload.commandId, status: "error", error: "Repository operation failed on the machine" },
	]);
});

test.each([
	{ name: "restic.snapshots" },
	{ name: "restic.init" },
	{ name: "restic.stats" },
	{ name: "restic.ls", snapshotId: "snapshot" },
	{ name: "restic.deleteSnapshots", snapshotIds: ["snapshot"] },
	{ name: "restic.tagSnapshots", snapshotIds: ["snapshot"], tags: { add: ["tag"] } },
] satisfies ResticCommandPayload["command"][])("forwards cancellation to the $name process", async (command) => {
	const failed = { exitCode: 1, stdout: "", stderr: "", error: "", summary: "", timedOut: false };
	const processResult = Promise.withResolvers<typeof failed>();
	const exec = vi.spyOn(node, "safeExec").mockReturnValue(processResult.promise);
	const spawn = vi.spyOn(node, "safeSpawn").mockReturnValue(processResult.promise);
	const payload = createRunPayload({ command });
	const { context, runningJobs, resultPayloads } = createContext();

	const done = runCommand(payload, context, runningJobs);
	await vi.waitFor(() => expect(exec.mock.calls.length + spawn.mock.calls.length).toBe(1));
	await Effect.runPromise(handleResticCancelCommand(context, { commandId: payload.commandId }));
	processResult.resolve(failed);
	await done;
	expect((exec.mock.calls[0] ?? spawn.mock.calls[0])?.[0].signal?.aborted).toBe(true);
	expect(resultPayloads()).toMatchObject([{ status: "error", error: "Restic command was cancelled" }]);
});

test("keeps initialization cancellable until the hostname key is added", async () => {
	const success = { exitCode: 0, stdout: "", stderr: "", timedOut: false };
	const key = Promise.withResolvers<typeof success>();
	const exec = vi.spyOn(node, "safeExec").mockResolvedValueOnce(success).mockReturnValueOnce(key.promise);
	const payload = createRunPayload({ command: { name: "restic.init" } });
	const { context, runningJobs, resultPayloads } = createContext();
	const done = runCommand(payload, context, runningJobs);
	await vi.waitFor(() => expect(exec).toHaveBeenCalledTimes(2));
	await Effect.runPromise(handleResticCancelCommand(context, { commandId: payload.commandId }));
	key.resolve(success);
	await done;
	expect(exec.mock.calls[1]?.[0].signal?.aborted).toBe(true);
	expect(resultPayloads()).toMatchObject([{ status: "error", error: "Restic command was cancelled" }]);
});

test("sends each further chunk only after the controller acks the previous one", async () => {
	const result = { data: "x".repeat(RESTIC_COMMAND_RESULT_CHUNK_SIZE * 2 + 1) };
	vi.spyOn(resticServer, "createRestic").mockReturnValue(fromPartial({ stats: () => Effect.succeed(result) }));
	const payload = createRunPayload();
	const { context, runningJobs, resultPayloads } = createContext({ ackChunks: false });
	const statuses = () => resultPayloads().map((resultPayload) => resultPayload.status);

	await Effect.runPromise(
		Effect.gen(function* () {
			yield* handleResticCommand(context, payload);
			yield* Effect.promise(() => waitForExpect(() => expect(statuses()).toEqual(["chunk"])));
			yield* Effect.sleep("50 millis");
			expect(statuses()).toEqual(["chunk"]);

			yield* handleResticResultAckCommand(context, { commandId: payload.commandId });
			yield* Effect.promise(() => waitForExpect(() => expect(statuses()).toEqual(["chunk", "chunk"])));

			yield* handleResticResultAckCommand(context, { commandId: payload.commandId });
			yield* Effect.promise(() =>
				waitForExpect(() => {
					expect(statuses()).toEqual(["chunk", "chunk", "success"]);
					expect(runningJobs.has(payload.commandId)).toBe(false);
				}),
			);
		}),
	);

	expect(reassemble(resultPayloads())).toEqual(result);
});

test("stops waiting for a chunk ack when the command is cancelled", async () => {
	const result = { data: "x".repeat(RESTIC_COMMAND_RESULT_CHUNK_SIZE * 2 + 1) };
	vi.spyOn(resticServer, "createRestic").mockReturnValue(fromPartial({ stats: () => Effect.succeed(result) }));
	const payload = createRunPayload();
	const { context, runningJobs, resultPayloads } = createContext({ ackChunks: false });

	await Effect.runPromise(
		Effect.gen(function* () {
			yield* handleResticCommand(context, payload);
			yield* Effect.promise(() => waitForExpect(() => expect(resultPayloads()).toHaveLength(1)));

			yield* handleResticCancelCommand(context, { commandId: payload.commandId });

			yield* Effect.promise(() =>
				waitForExpect(() => {
					expect(runningJobs.has(payload.commandId)).toBe(false);
					expect(resultPayloads().at(-1)).toEqual({
						commandId: payload.commandId,
						status: "error",
						error: "Restic command was cancelled",
					});
				}),
			);
		}),
	);
});

const remoteMirror = {
	name: "restic.copy",
	tag: "daily",
	destinationConfig: { backend: "rest", url: "https://mirror.test" },
} as const;

test.each([
	[
		"a symlink to another path inside approved storage",
		{ repositoryConfig: { backend: "local", trustedRootId: "repositories", path: "alias/repo" } },
	],
	[
		"a relative escape",
		{ repositoryConfig: { backend: "local", trustedRootId: "repositories", path: "../outside" } },
	],
	["an unapproved root", { repositoryConfig: { backend: "local", trustedRootId: "missing", path: "repo" } }],
	[
		"a local mirror destination",
		{ command: { ...remoteMirror, destinationConfig: { backend: "local", path: "/backup" } } },
	],
	[
		"an rclone mirror destination",
		{ command: { ...remoteMirror, destinationConfig: { backend: "rclone", remote: "server", path: "repo" } } },
	],
	["an untagged mirror", { command: { ...remoteMirror, tag: undefined } }],
	["custom mirror flags", { command: { ...remoteMirror, customResticParams: ["--no-lock"] } }],
	["an empty snapshot selection", { command: { ...remoteMirror, snapshotIds: [] } }],
	["an rclone repository", { repositoryConfig: { backend: "rclone", remote: "drive", path: "/repo" } }],
	[
		"a repository outside every trusted root",
		{ repositoryConfig: { backend: "local" as const, path: path.join(outsidePath, "repository") } },
	],
])("rejects %s before running restic", async (_name, overrides) => {
	const createRestic = vi.spyOn(resticServer, "createRestic");
	const payload = createRunPayload(overrides as Partial<ResticCommandPayload>);
	const { context, runningJobs, resultPayloads } = createContext();

	await runCommand(payload, context, runningJobs);

	expect(createRestic).not.toHaveBeenCalled();
	expect(resultPayloads()).toEqual([
		expect.objectContaining({
			commandId: payload.commandId,
			status: "error",
			error: "Repository operation failed on the machine",
		}),
	]);
});

test("a remote agent can initialize a network repository without a local storage root", async () => {
	const init = vi.fn(() => Effect.succeed({ success: true, error: null }));
	vi.spyOn(resticServer, "createRestic").mockReturnValue(fromPartial({ init }));
	const payload = createRunPayload({
		repositoryConfig: { backend: "rest", url: "https://repo.test" },
		command: { name: "restic.init" },
	});
	const { context, runningJobs, resultPayloads } = createContext();
	context.trustedRoots = createTrustedRootRegistry();
	await runCommand(payload, context, runningJobs);
	expect(reassemble(resultPayloads())).toEqual({ success: true, error: null });
	expect(init).toHaveBeenCalledWith(payload.repositoryConfig, {
		organizationId: "org-1",
		signal: expect.any(AbortSignal),
	});
});

test("the built-in agent preserves network mirror options and progress", async () => {
	const destinationConfig = { backend: "local", path: "/backup" } as const;
	const copy = vi.fn((...args: Parameters<ReturnType<typeof resticServer.createRestic>["copy"]>) =>
		Effect.sync(() => {
			args[2].onMessage?.("copying");
			return { success: true };
		}),
	);
	vi.spyOn(resticServer, "createRestic").mockReturnValue(fromPartial({ copy }));
	const payload = createRunPayload({
		repositoryConfig: { backend: "rest", url: "https://source.test" },
		reportProgress: true,
		command: {
			name: "restic.copy",
			destinationConfig,
			customResticParams: ["--pack-size 64"],
			snapshotIds: ["snapshot"],
		},
	});
	const { context, runningJobs, resultPayloads } = createContext();
	context.repositories = builtinRepositories;

	await runCommand(payload, context, runningJobs);
	expect(reassemble(resultPayloads())).toEqual({ success: true });
	expect(resultPayloads()[0]).toEqual({ commandId: payload.commandId, status: "progress", message: "copying" });
	expect(copy).toHaveBeenCalledWith(
		payload.repositoryConfig,
		destinationConfig,
		expect.objectContaining({
			organizationId: "org-1",
			snapshotIds: ["snapshot"],
			customResticParams: ["--pack-size 64"],
			signal: expect.any(AbortSignal),
		}),
	);
});

test.each([true, undefined] as const)(
	"remote copy respects the resolved path, snapshots and progress opt-in (%s)",
	async (reportProgress) => {
		const copy = vi.fn(() => Effect.succeed({ success: true }));
		vi.spyOn(resticServer, "createRestic").mockReturnValue(fromPartial({ copy }));
		const payload = createRunPayload({
			command: { ...remoteMirror, snapshotIds: ["snapshot"] },
			reportProgress,
		});
		const { context, runningJobs, resultPayloads } = createContext();
		await runCommand(payload, context, runningJobs);
		expect(reassemble(resultPayloads())).toEqual({ success: true });
		expect(copy).toHaveBeenCalledWith(
			{ backend: "local", path: path.join(trustedRootPath, "repository") },
			remoteMirror.destinationConfig,
			{
				organizationId: "org-1",
				tag: "daily",
				snapshotIds: ["snapshot"],
				signal: expect.any(AbortSignal),
				onMessage: reportProgress ? expect.any(Function) : undefined,
				customResticParams: undefined,
			},
		);
	},
);
