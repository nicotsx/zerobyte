import type { Repository } from "~/server/db/schema";
import { LOCAL_AGENT_ID } from "../../agents/constants";
import {
	assertSourceRestoreDestination,
	getRestoreBrowsePath,
	type RestoreDestination,
	type RestoreSnapshot,
} from "../helpers/restore-plan";
import { decryptRepositoryConfig } from "../repository-config-secrets";
import type { RestoreRunPayload } from "@zerobyte/contracts/agent-protocol";
import type { TaskResult } from "~/schemas/tasks";
import { repoMutex } from "../../../core/repository-mutex";
import { resticDeps } from "../../../core/restic";
import { agentManager, type RestoreExecutionProgress } from "../../agents/agents-manager";
import { runTaskLifecycle, TaskCancelledError } from "../../tasks/tasks.lifecycle";
import { taskStore } from "../../tasks/tasks.store";

type RestoreExecutionOptions = Omit<RestoreRunPayload["options"], "organizationId" | "basePath">;

type RestoreCommandParams = {
	repository: Repository;
	snapshot: RestoreSnapshot;
	snapshotId: string;
	destination: RestoreDestination;
	options: RestoreExecutionOptions;
};

const getRestoreAgentId = (destination: RestoreDestination) =>
	destination.kind === "server" ? LOCAL_AGENT_ID : destination.agentId;

type RestoreExecutionRequest = RestoreCommandParams & {
	restoreId: string;
	signal: AbortSignal;
	onProgress: (progress: RestoreExecutionProgress) => void;
};

type RestoreTaskResult = Extract<TaskResult, { kind: "restore" }>;

const createRestoreRunPayload = async (request: RestoreExecutionRequest): Promise<RestoreRunPayload> => {
	const { repository, snapshot, destination, options } = request;
	const { organizationId } = repository;
	const repositoryConfig = await decryptRepositoryConfig(repository.config);
	const { customPassword, isExistingRepository } = repositoryConfig;
	let resticPassword = customPassword;
	if (!isExistingRepository || !resticPassword) {
		const encryptedResticPassword = await resticDeps.getOrganizationResticPassword(organizationId);
		resticPassword = await resticDeps.resolveSecret(encryptedResticPassword);
	}

	let target = "/";
	let targetRootId: string | undefined;
	let include = options.include;

	if (destination.kind === "server") {
		target = destination.path;
	} else if (destination.location.kind === "folder") {
		target = destination.location.folder.relativePath;
		targetRootId = destination.location.folder.rootId;
	} else if (!include?.length) {
		include = snapshot.paths;
	}

	return {
		restoreId: request.restoreId,
		organizationId,
		repositoryId: repository.shortId,
		snapshotId: snapshot.id,
		target,
		targetRootId,
		repositoryConfig,
		runtime: { password: resticPassword },
		options: { ...options, organizationId, basePath: getRestoreBrowsePath(snapshot.paths), include },
	};
};

const executeAgentRestore = async (request: RestoreExecutionRequest) => {
	if (request.destination.kind === "source") {
		await assertSourceRestoreDestination(request.repository, request.snapshot, request.destination);
	}

	const payload = await createRestoreRunPayload(request);
	const started = await agentManager.startRestore(getRestoreAgentId(request.destination), {
		payload,
		signal: request.signal,
		onProgress: request.onProgress,
	});

	if (started.status === "unavailable") {
		throw started.error;
	}

	const result = await started.result;
	switch (result.status) {
		case "completed":
			return result.result;
		case "cancelled":
			throw new TaskCancelledError(result.message ?? "Restore was cancelled");
		case "failed":
			throw new Error(result.error);
		case "unavailable":
			throw result.error;
	}
};

const executeRestore = async (request: RestoreExecutionRequest) => {
	const releaseLock = await repoMutex.acquireShared(
		request.repository.id,
		`restore:${request.restoreId}`,
		request.signal,
	);

	try {
		return await executeAgentRestore(request);
	} finally {
		releaseLock();
	}
};

const runRestoreTask = async (
	params: RestoreCommandParams,
	restoreId: string,
	signal: AbortSignal,
): Promise<RestoreTaskResult> => {
	const result = await executeRestore({
		...params,
		restoreId,
		signal,
		onProgress: (progress) => taskStore.updateProgress(restoreId, { kind: "restore", progress }),
	});

	return { kind: "restore", result };
};

export const createRestoreCommand = (params: RestoreCommandParams) => {
	return {
		start: () => {
			const { repository, destination, snapshotId } = params;
			let target = "/";
			if (destination.kind === "server") {
				target = destination.path;
			} else if (destination.location.kind === "folder") {
				const { rootId, relativePath } = destination.location.folder;
				target = relativePath ? `${rootId}/${relativePath}` : rootId;
			}

			const task = taskStore.create({
				organizationId: repository.organizationId,
				resourceType: "repository",
				resourceId: repository.shortId,
				operationKey: snapshotId,
				targetDisplayName: repository.name,
				targetAgentId: getRestoreAgentId(destination),
				input: { kind: "restore", repositoryId: repository.shortId, snapshotId, target },
			});

			void runTaskLifecycle({
				taskId: task.id,
				label: "restore task",
				cancellable: true,
				run: (signal) => runRestoreTask(params, task.id, signal),
			});

			return { restoreId: task.id, status: "started" as const };
		},
	};
};
