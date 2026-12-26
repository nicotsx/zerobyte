import { safeExec } from "@zerobyte/core/node";
import { Cause, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, expect, test, vi } from "vitest";
import { RCLONE_CONFIG_FILE } from "~/server/core/constants";
import { listRcloneRemotes } from "../rclone";

vi.mock("@zerobyte/core/node", async (importOriginal) => ({
	...(await importOriginal<typeof import("@zerobyte/core/node")>()),
	safeExec: vi.fn(),
}));

afterEach(() => vi.clearAllMocks());

test("discovers only remote names and types from one command, without reading credentials", async () => {
	vi.mocked(safeExec).mockResolvedValueOnce({
		exitCode: 0,
		stdout: JSON.stringify([
			{ name: "primary", type: "s3", source: "file", description: "private details" },
			{ name: "archive photos", type: "drive", source: "environment" },
		]),
		stderr: "",
		timedOut: false,
	});

	expect(await Effect.runPromise(listRcloneRemotes)).toEqual([
		{ name: "primary", type: "s3" },
		{ name: "archive photos", type: "drive" },
	]);
	expect(safeExec).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			command: "rclone",
			args: ["listremotes", "--json"],
			env: { RCLONE_CONFIG: RCLONE_CONFIG_FILE },
		}),
	);
});

test("returns an empty inventory when rclone reports no configured remotes", async () => {
	vi.mocked(safeExec).mockResolvedValueOnce({ exitCode: 0, stdout: "[]", stderr: "", timedOut: false });
	expect(await Effect.runPromise(listRcloneRemotes)).toEqual([]);
});

test.each([
	{ exitCode: 1, stdout: "[]" },
	{ exitCode: 0, stdout: "invalid" },
	{ exitCode: 0, stdout: '[{"name":3}]' },
])("fails discovery on invalid rclone output or command failure ($stdout)", async (result) => {
	vi.mocked(safeExec).mockResolvedValueOnce({ ...result, stderr: "", timedOut: false });
	expect(await Effect.runPromise(Effect.flip(listRcloneRemotes))).toBeInstanceOf(Error);
});

const mockPendingCommand = () => {
	const started = Promise.withResolvers<AbortSignal>();
	vi.mocked(safeExec).mockImplementationOnce(({ signal }) => {
		if (!signal) throw new Error("Missing abort signal");
		started.resolve(signal);
		return new Promise((resolve) => {
			signal.addEventListener("abort", () => resolve({ exitCode: 1, stdout: "", stderr: "", timedOut: false }), {
				once: true,
			});
		});
	});
	return started.promise;
};

test("interrupting discovery aborts the running rclone command", async () => {
	const started = mockPendingCommand();
	const controller = new AbortController();
	const exit = Effect.runPromiseExit(listRcloneRemotes, { signal: controller.signal });
	const command = await started;
	controller.abort();
	const result = await exit;
	expect(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause)).toBe(true);
	expect(command.aborted).toBe(true);
});

test("timing out discovery aborts rclone and fails the lookup", async () => {
	const started = mockPendingCommand();
	const result = await Effect.runPromise(
		Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(listRcloneRemotes);
			yield* Effect.promise(() => started);
			yield* TestClock.adjust("10 seconds");
			return yield* Effect.flip(Fiber.join(fiber));
		}).pipe(Effect.provide(TestClock.layer())),
	);

	expect(result.message).toBe("Timed out listing rclone remotes");
	expect((await started).aborted).toBe(true);
});
