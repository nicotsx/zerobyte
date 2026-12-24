import type { ControllerMessage } from "@zerobyte/contracts/agent-protocol";
import { Effect, Queue } from "effect";
import { afterEach, expect, test, vi } from "vitest";
import { repoMutex } from "~/server/core/repository-mutex";
import { createTestRepository } from "~/test/helpers/repository";
import { createResticCommands } from "../controller/restic-commands";

afterEach(() => vi.useRealTimers());

test("cancelling a command waiting for queue space never sends it", async () => {
	const repository = await createTestRepository();
	const queue = Effect.runSync(Queue.bounded<string>(1));
	Effect.runSync(Queue.offer(queue, "busy"));
	const abort = new AbortController();
	const send = vi.fn((message: ControllerMessage) => Queue.offer(queue, message.type));
	const commands = createResticCommands(send);
	const result = Effect.runPromise(
		commands.run({
			organizationId: repository.organizationId,
			repositoryConfig: repository.config,
			runtime: { password: "password" },
			command: { name: "restic.forget", tag: "daily", retentionPolicy: { keepDaily: 1 } },
			signal: abort.signal,
		}),
	);
	const rejected = expect(result).rejects.toThrow("cancelled");
	await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
	abort.abort();
	await rejected;
	expect(commands.size).toBe(0);
	expect(Effect.runSync(Queue.take(queue))).toBe("busy");
	expect(Queue.sizeUnsafe(queue)).toBe(0);
	expect(send).toHaveBeenCalledOnce();
});

const startWriter = async (cancelAccepted: boolean) => {
	const repository = await createTestRepository();
	const abort = new AbortController();
	const sent: ControllerMessage[] = [];
	const commands = createResticCommands((message) =>
		Effect.sync(() => {
			sent.push(message);
			return message.type !== "restic.cancel" || cancelAccepted;
		}),
	);
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	const first = repoMutex.withExclusive(repository, "forget", () =>
		commands.run({
			organizationId: repository.organizationId,
			repositoryConfig: repository.config,
			runtime: { password: "password" },
			command: { name: "restic.forget", tag: "daily", retentionPolicy: { keepDaily: 1 } },
			signal: abort.signal,
		}),
	);
	await vi.advanceTimersByTimeAsync(0);
	const request = sent[0];
	if (request?.type !== "restic.command") throw new Error("Expected command");

	return { repository, abort, commands, sent, first, commandId: request.payload.commandId };
};

test.each(["reply", "timeout", "disconnect", "failed send"])(
	"writer cancellation keeps the repository lock until %s",
	async (outcome) => {
		const { repository, abort, commands, sent, first, commandId } = await startWriter(outcome !== "failed send");
		const rejected = expect(first).rejects.toThrow("cancelled");

		const next = vi.fn(async () => {});
		const second = repoMutex.withExclusive(repository, "next", next);
		abort.abort();
		await vi.advanceTimersByTimeAsync(0);
		expect(sent[1]).toEqual({ type: "restic.cancel", payload: { commandId } });

		if (outcome !== "failed send") {
			await vi.advanceTimersByTimeAsync(9_999);
			expect(next).not.toHaveBeenCalled();
			expect(repoMutex.isLocked(repository.id)).toBe(true);
			if (outcome === "reply") {
				await Effect.runPromise(commands.receive({ commandId, status: "error", error: "cancelled" }));
			} else if (outcome === "disconnect") {
				await Effect.runPromise(commands.close);
			} else {
				await vi.advanceTimersByTimeAsync(1);
			}
		}
		await rejected;
		await vi.advanceTimersByTimeAsync(500);
		await second;
		expect(next).toHaveBeenCalledOnce();
		expect(commands.size).toBe(0);
	},
);

test("refused queue admission distinguishes an unsent command from a lost reply", async () => {
	const commands = createResticCommands(() => Effect.succeed(false));
	const repository = await createTestRepository();
	const result = commands.run({
		organizationId: repository.organizationId,
		repositoryConfig: repository.config,
		runtime: { password: "password" },
		command: { name: "restic.init" },
	});
	await expect(Effect.runPromise(result)).rejects.toMatchObject({ _tag: "ResticNotDispatched" });
	expect(commands.size).toBe(0);
});
