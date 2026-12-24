import { useBuiltinRepositoryAgent } from "~/test/helpers/repository-agent";
import { afterEach, describe, expect, test, vi } from "vitest";
import { repositoriesTable } from "~/server/db/schema";
import { db } from "~/server/db/db";
import { Effect } from "effect";
import { failOnAbort } from "@zerobyte/core/node";
import { createTestRepository } from "~/test/helpers/repository";
import { repoMutex } from "~/server/core/repository-mutex";
import { restic } from "~/server/core/restic";
import { repositoriesService } from "~/server/modules/repositories/repositories.service";
import { agentManager } from "~/server/modules/agents/agents-manager";
import { RepositoryHealthCheckJob } from "../repository-healthchecks";

useBuiltinRepositoryAgent();

describe("RepositoryHealthCheckJob", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		db.delete(repositoriesTable).run();
	});

	test("skips repositories opted out of automatic health checks", async () => {
		const enabledRepository = await createTestRepository({ status: "healthy", autoCheckEnabled: true });
		await createTestRepository({ status: "healthy", autoCheckEnabled: false });
		const checkHealth = vi.spyOn(repositoriesService, "checkHealth").mockResolvedValue({ lastError: null });

		const job = new RepositoryHealthCheckJob();
		const signal = new AbortController().signal;
		await job.run({ signal, track: vi.fn() });

		expect(checkHealth).toHaveBeenCalledOnce();
		expect(checkHealth).toHaveBeenCalledWith(enabledRepository.shortId, signal);
	});

	test.each(["local", "remote-agent"])(
		"skips repositories when %s is offline without touching their health",
		async (agentId) => {
			await createTestRepository({ status: "healthy", autoCheckEnabled: true, agentId });
			const isAgentReady = vi.spyOn(agentManager, "isAgentReady").mockReturnValue(false);
			const checkHealth = vi.spyOn(repositoriesService, "checkHealth").mockResolvedValue({ lastError: null });

			await new RepositoryHealthCheckJob().run({ signal: new AbortController().signal, track: vi.fn() });

			expect(isAgentReady).toHaveBeenCalledWith(agentId);
			expect(checkHealth).not.toHaveBeenCalled();
		},
	);

	test("shutdown interrupts a check queued behind a backup without waiting for the lock", async () => {
		const repository = await createTestRepository({ status: "healthy", autoCheckEnabled: true });
		const release = await repoMutex.acquireShared(repository.id, "backup");
		const exclusive = vi.spyOn(repoMutex, "acquireExclusive");
		const check = vi.spyOn(restic, "check");
		const shutdown = new AbortController();
		try {
			const running = new RepositoryHealthCheckJob().run({ signal: shutdown.signal, track: vi.fn() });
			await vi.waitFor(() => expect(exclusive).toHaveBeenCalledOnce());
			shutdown.abort();
			await running;
			expect(check).not.toHaveBeenCalled();
		} finally {
			release();
		}
	});

	test("shutdown interrupts an active check without recording a failure or starting another check", async () => {
		const first = await createTestRepository({ status: "healthy", autoCheckEnabled: true });
		const second = await createTestRepository({ status: "healthy", autoCheckEnabled: true });
		const shutdown = new AbortController();
		const exited = Promise.withResolvers<void>();
		const check = vi.spyOn(restic, "check").mockReturnValue(
			Effect.promise(async () => {
				await exited.promise;
				return { success: false, hasErrors: true, output: "", error: "Operation aborted" };
			}),
		);
		const running = new RepositoryHealthCheckJob().run({ signal: shutdown.signal, track: vi.fn() });

		try {
			await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
			shutdown.abort();
			await new Promise((resolve) => setImmediate(resolve));
			expect(repoMutex.isLocked(first.id) || repoMutex.isLocked(second.id)).toBe(true);
		} finally {
			exited.resolve();
			await running;
		}
		expect(check).toHaveBeenCalledOnce();
		expect(check).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ signal: shutdown.signal }));
		for (const repository of [first, second]) {
			expect(repoMutex.isLocked(repository.id)).toBe(false);
			expect(await db.query.repositoriesTable.findFirst({ where: { id: repository.id } })).toMatchObject({
				status: "healthy",
				lastChecked: null,
			});
		}
	});

	test("shutdown aborts a remote check even when the agent never replies", async () => {
		const repository = await createTestRepository({
			status: "healthy",
			autoCheckEnabled: true,
			agentId: "remote-agent",
		});
		vi.spyOn(agentManager, "isAgentReady").mockReturnValue(true);
		const command = vi
			.spyOn(agentManager, "runResticCommand")
			.mockImplementation((_, request) => failOnAbort(request.signal, "cancelled"));
		const shutdown = new AbortController();
		const running = new RepositoryHealthCheckJob().run({ signal: shutdown.signal, track: vi.fn() });
		await vi.waitFor(() =>
			expect(command).toHaveBeenCalledWith(
				repository.agentId,
				expect.objectContaining({ command: { name: "restic.check" }, signal: shutdown.signal }),
			),
		);
		shutdown.abort();
		await running;
		expect(repoMutex.isLocked(repository.id)).toBe(false);
		expect(await db.query.repositoriesTable.findFirst({ where: { id: repository.id } })).toMatchObject({
			status: "healthy",
			lastChecked: null,
		});
	});
});
