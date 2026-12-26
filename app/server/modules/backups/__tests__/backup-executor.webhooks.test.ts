import { builtinRepositories } from "../../../../../apps/agent/src/repository-access";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { Effect } from "effect";
import { afterEach, expect, test, vi } from "vitest";
import waitForExpect from "wait-for-expect";
import {
	createControllerMessage,
	createAgentMessage,
	parseControllerMessage,
	parseAgentMessage,
} from "@zerobyte/contracts/agent-protocol";
import * as node from "@zerobyte/core/node";
import { config } from "~/server/core/config";
import { withContext } from "~/server/core/request-context";
import { agentManager, type BackupExecutionResult } from "~/server/modules/agents/agents-manager";
import { createTestVolume } from "~/test/helpers/volume";
import { createTestRepository } from "~/test/helpers/repository";
import { createTestBackupSchedule } from "~/test/helpers/backup";
import { generateBackupOutput } from "~/test/helpers/restic";
import { TEST_ORG_ID } from "~/test/helpers/organization";
import { handleBackupRunCommand } from "../../../../../apps/agent/src/commands/backup-run";
import { createBuiltinRootRegistry } from "../../../../../apps/agent/src/trusted-roots";
import type { ControllerCommandContext, RunningJob } from "../../../../../apps/agent/src/context";
import { resticDeps } from "../../../../../apps/agent/src/restic/deps";
import { executionPlanner } from "~/server/execution/planner";
import { requirePlan } from "~/server/execution/require-plan";
import { backupExecutor } from "../backup-executor";
import { useLocalVolumeHost } from "~/test/helpers/volume-host";

useLocalVolumeHost();

afterEach(() => {
	vi.restoreAllMocks();
});

test.each([
	{ runtime: "desktop" as const, allowed: false, pre: true, completed: true },
	{ runtime: "server" as const, allowed: false, pre: true, completed: false },
	{ runtime: "server" as const, allowed: true, pre: true, completed: true },
	{ runtime: "server" as const, allowed: false, pre: false, completed: true },
])(
	"$runtime backup executes webhooks according to its origin policy (allowlisted: $allowed, prehook: $pre)",
	async ({ runtime, allowed, pre, completed }) => {
		const actions: string[] = [];
		const webhookServer = createServer(async (request, response) => {
			for await (const _chunk of request) {
			}
			actions.push(request.url ?? "");
			response.writeHead(204);
			response.end();
		});
		await new Promise<void>((resolve) => {
			webhookServer.listen(0, "127.0.0.1", resolve);
		});
		const address = webhookServer.address();
		if (!address || typeof address === "string") throw new Error("Expected webhook server address");
		const origin = `http://127.0.0.1:${address.port}`;

		vi.spyOn(config, "runtime", "get").mockReturnValue(runtime);
		vi.spyOn(config, "webhookAllowedOrigins", "get").mockReturnValue(allowed ? [origin] : []);
		vi.spyOn(node, "safeSpawn").mockImplementation(async () => {
			actions.push("backup");
			return { exitCode: 0, summary: generateBackupOutput(), error: "" };
		});
		vi.spyOn(agentManager, "runBackup").mockImplementation(async (_agentId, request) => {
			const decoded = parseControllerMessage(createControllerMessage("backup.run", request.payload));
			if (!decoded?.success || decoded.data.type !== "backup.run") throw new Error("Invalid backup dispatch");
			const payload = decoded.data.payload;
			const jobs = new Map<string, RunningJob>();
			let result: BackupExecutionResult | undefined;
			const setRunningJob = (jobId: string, job: RunningJob) =>
				Effect.sync(() => {
					jobs.set(jobId, job);
				});

			const deleteRunningJob = (jobId: string) =>
				Effect.sync(() => {
					jobs.delete(jobId);
				});

			const context: ControllerCommandContext = {
				resticDeps,
				repositories: builtinRepositories,
				trustedRoots: createBuiltinRootRegistry(),
				getRunningJob: (jobId) => Effect.succeed(jobs.get(jobId)),
				startJob: (jobId, job, run) =>
					setRunningJob(jobId, job).pipe(
						Effect.andThen(
							Effect.forkChild(run.pipe(Effect.ensuring(deleteRunningJob(jobId)), Effect.interruptible)),
						),
						Effect.asVoid,
						Effect.uninterruptible,
					),
				send: (outbound) =>
					Effect.sync(() => {
						const message = parseAgentMessage(createAgentMessage(outbound.type, outbound.payload));
						if (!message?.success) throw new Error("Invalid agent event");
						if (message.data.type === "backup.completed") {
							result = {
								status: "completed",
								exitCode: message.data.payload.exitCode,
								result: message.data.payload.result,
								warningDetails: message.data.payload.warningDetails ?? null,
							};
						} else if (message.data.type === "backup.failed") {
							result = { status: "failed", error: message.data.payload.error };
						}
					}),
			};

			await Effect.runPromise(
				Effect.gen(function* () {
					yield* handleBackupRunCommand(context, payload);
					yield* Effect.promise(() =>
						waitForExpect(() => {
							expect(result).toBeDefined();
						}),
					);
				}),
			);
			if (!result) throw new Error("Expected backup outcome");

			return result;
		});

		try {
			const volume = await createTestVolume({ config: { backend: "directory", path: tmpdir() } });
			const repository = await createTestRepository();
			const schedule = await createTestBackupSchedule({
				volumeId: volume.id,
				repositoryId: repository.id,
				backupWebhooks: {
					pre: pre ? { url: `${origin}/pre` } : null,
					post: { url: `${origin}/post` },
				},
			});

			const result = await withContext({ organizationId: TEST_ORG_ID }, () =>
				backupExecutor.execute({
					jobId: "webhook-backup",
					target: requirePlan(executionPlanner.backup(schedule.organizationId, volume, repository)),
					schedule,
					volume,
					repository,
					signal: new AbortController().signal,
					onProgress: () => {},
				}),
			);

			const blockedWebhookError = `${pre ? "pre" : "post"} webhook URL origin is not allowed. Add ${origin} to WEBHOOK_ALLOWED_ORIGINS.`;

			expect(result.status).toBe(completed ? "completed" : "failed");
			if (completed) {
				expect(result).toMatchObject({
					warningDetails: runtime === "server" && !allowed ? blockedWebhookError : null,
				});
				expect(actions).toEqual(pre ? ["/pre", "backup", "/post"] : ["backup"]);
			} else {
				expect(result).toMatchObject({ error: blockedWebhookError });
				expect(actions).toEqual([]);
			}
		} finally {
			webhookServer.closeAllConnections();
			if (webhookServer.listening) {
				await new Promise<void>((resolve, reject) => {
					webhookServer.close((error) => (error ? reject(error) : resolve()));
				});
			}
		}
	},
);
