import type { Repository } from "~/server/db/schema";
import {
	assertSourceRestoreAccess,
	getRestoreBrowsePath,
	type RestoreDestination,
	type RestoreSnapshot,
} from "../helpers/restore-plan";
import { assertAgentAccess } from "../repository-access";
import { prepareRepositoryExecution } from "../helpers/repository-execution";
import type { RestoreRunPayload } from "@zerobyte/contracts/agent-protocol";
import type { TaskResult } from "~/schemas/tasks";
import { repoMutex } from "../../../core/repository-mutex";
import { agentManager } from "../../agents/agents-manager";
import { runTaskLifecycle, TaskCancelledError } from "../../tasks/tasks.lifecycle";
import { taskStore } from "../../tasks/tasks.store";

type RestoreExecutionOptions = Omit<RestoreRunPayload["options"], "organizationId" | "basePath">;

type RestoreCommandParams = {
	repository: Repository;
	snapshot: RestoreSnapshot;
	destination: RestoreDestination;
	options: RestoreExecutionOptions;
};

type RestoreTaskResult = Extract<TaskResult, { kind: "restore" }>;

export type RestoreExecution = (
	params: RestoreCommandParams,
	restoreId: string,
	signal: AbortSignal,
) => Promise<RestoreTaskResult>;

const runRestoreTask: RestoreExecution = async ({ repository, snapshot, destination, options }, restoreId, signal) => {
	return repoMutex.withShared(
		repository,
		`restore:${restoreId}`,
		async () => {
			// The source or its permissions can change while the task waits for the lock.
			if (destination.kind !== "server") {
				await assertSourceRestoreAccess(repository, snapshot, destination);
			}

			const { agentId, organizationId } = destination.agent;
			const credentials = await prepareRepositoryExecution(repository);
			assertAgentAccess(repository, agentId);
			const started = await agentManager.startRestore(agentId, {
				payload: {
					restoreId,
					organizationId,
					repositoryId: repository.shortId,
					snapshotId: snapshot.id,
					target: destination.target,
					targetRootId: destination.targetRootId,
					...credentials,
					options: { ...options, organizationId, basePath: getRestoreBrowsePath(snapshot.paths) },
				},
				signal,
				onProgress: (progress) => taskStore.updateProgress(restoreId, { kind: "restore", progress }),
			});
			if (started.status === "unavailable") throw started.error;

			const result = await started.result;
			switch (result.status) {
				case "completed":
					return { kind: "restore", result: result.result };
				case "cancelled":
					throw new TaskCancelledError(result.message ?? "Restore was cancelled");
				case "failed":
					throw new Error(result.error);
				case "unavailable":
					throw result.error;
			}
		},
		signal,
	);
};

export const createRestoreCommand = (params: RestoreCommandParams) => ({
	start: () => {
		const { repository, destination, snapshot } = params;
		const snapshotId = snapshot.short_id;
		const task = taskStore.create({
			organizationId: destination.agent.organizationId,
			resourceType: "repository",
			resourceId: repository.shortId,
			operationKey: snapshotId,
			targetDisplayName: repository.name,
			targetAgentId: destination.agent.agentId,
			input: { kind: "restore", repositoryId: repository.shortId, snapshotId, target: destination.displayTarget },
		});

		void runTaskLifecycle({
			taskId: task.id,
			label: "restore task",
			cancellable: true,
			run: (signal) => runRestoreTask(params, task.id, signal),
		});

		return { restoreId: task.id, status: "started" as const };
	},
});
