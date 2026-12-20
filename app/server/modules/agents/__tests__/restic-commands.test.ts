import type { ControllerMessage } from "@zerobyte/contracts/agent-protocol";
import { Effect } from "effect";
import { afterEach, expect, test, vi } from "vitest";
import { repoMutex } from "~/server/core/repository-mutex";
import { createTestRepository } from "~/test/helpers/repository";
import { createResticCommands } from "../controller/restic-commands";

afterEach(() => vi.useRealTimers());

test.each(["timeout", "failed send", "disconnect"])(
	"an unconfirmed built-in writer holds its lease through worker teardown on %s",
	async (failure) => {
		const repository = await createTestRepository();
		const abort = new AbortController();
		const terminated = Promise.withResolvers<void>();
		const retire = vi.fn(() => terminated.promise);
		const sent: ControllerMessage[] = [];
		const commands = createResticCommands(
			(message) =>
				Effect.sync(() => {
					sent.push(message);
					return message.type !== "restic.cancel" || failure !== "failed send";
				}),
			Effect.promise(retire),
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
		const rejected = expect(first).rejects.toThrow(failure === "disconnect" ? "session closed" : "cancelled");
		await vi.advanceTimersByTimeAsync(0);
		expect(sent[0]?.type).toBe("restic.command");

		if (failure === "disconnect") {
			await Effect.runPromise(commands.close);
		} else {
			abort.abort();
			await vi.advanceTimersByTimeAsync(0);
			expect(sent[1]?.type).toBe("restic.cancel");
		}
		if (failure === "timeout") {
			await vi.advanceTimersByTimeAsync(9_999);
			expect(retire).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(2);
		}

		const secondWriter = vi.fn(() => Promise.resolve());
		const second = repoMutex.withExclusive(repository, "repair", secondWriter);
		try {
			await vi.advanceTimersByTimeAsync(500);
			expect(retire).toHaveBeenCalledOnce();
			expect(repoMutex.isLocked(repository.id)).toBe(true);
			expect(secondWriter).not.toHaveBeenCalled();
		} finally {
			terminated.resolve();
			await vi.advanceTimersByTimeAsync(500);
		}
		await rejected;
		await second;
		expect(secondWriter).toHaveBeenCalledOnce();
		expect(commands.size).toBe(0);
	},
);
