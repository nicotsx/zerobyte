import { builtinRepositories } from "../../repository-access";
import { Effect } from "effect";
import { expect } from "vitest";
import waitForExpect from "wait-for-expect";
import { fromPartial } from "@total-typescript/shoehorn";
import { createAgentMessage, parseAgentMessage, type BackupRunPayload } from "@zerobyte/contracts/agent-protocol";
import { handleBackupRunCommand } from "../backup-run";
import type { ControllerCommandContext, RunningJob } from "../../context";
import { createBuiltinRootRegistry } from "../../trusted-roots";
import { resticDeps } from "../../restic/deps";

export const createRunPayload = (overrides: Partial<BackupRunPayload> = {}) =>
	fromPartial<BackupRunPayload>({
		jobId: "job-1",
		scheduleId: "schedule-1",
		organizationId: "org-1",
		source: { rootId: "local-filesystem", relativePath: "tmp" },
		repositoryConfig: {
			backend: "rest",
			url: "https://repository.example.test/backup",
		},
		options: {
			oneFileSystem: false,
			excludePatterns: null,
			excludeIfPresent: null,
			includePaths: null,
			includePatterns: null,
			customResticParams: null,
			compressionMode: "auto",
		},
		runtime: {
			password: "password",
		},
		webhooks: { pre: null, post: null },
		webhookAllowedOrigins: [],
		webhookTimeoutMs: 60_000,
		...overrides,
	});

export const runBackupCommand = async (
	payload: BackupRunPayload,
	trustedRoots = createBuiltinRootRegistry(),
	runningJobs = new Map<string, RunningJob>(),
	cancelOnStart = false,
) => {
	const outboundMessages: string[] = [];
	const messagesAtCleanup: string[] = [];

	const setRunningJob = (jobId: string, job: RunningJob) =>
		Effect.sync(() => {
			runningJobs.set(jobId, job);
		});

	const deleteRunningJob = (jobId: string) =>
		Effect.sync(() => {
			messagesAtCleanup.push(...outboundMessages);
			runningJobs.delete(jobId);
		});

	const context: ControllerCommandContext = {
		repositories: builtinRepositories,
		trustedRoots,
		resticDeps,
		getRunningJob: (jobId) => Effect.succeed(runningJobs.get(jobId)),
		startJob: (jobId, job, run) =>
			setRunningJob(jobId, job).pipe(
				Effect.andThen(
					Effect.forkChild(run.pipe(Effect.ensuring(deleteRunningJob(jobId)), Effect.interruptible)),
				),
				Effect.asVoid,
				Effect.uninterruptible,
			),
		send: (message) =>
			Effect.sync(() => {
				outboundMessages.push(createAgentMessage(message.type, message.payload));

				if (cancelOnStart && message.type === "backup.started") {
					runningJobs.get(payload.jobId)?.abortController.abort();
				}
			}),
	};

	await Effect.runPromise(
		Effect.gen(function* () {
			yield* handleBackupRunCommand(context, payload);
			yield* Effect.promise(() =>
				waitForExpect(() => {
					expect(runningJobs.has(payload.jobId)).toBe(false);
				}),
			);
		}),
	);

	return messagesAtCleanup.map((message) => parseAgentMessage(message));
};
