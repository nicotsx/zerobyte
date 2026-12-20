import type { AgentTarget } from "~/server/execution/planner";
import type { RepositoryBackend } from "@zerobyte/core/restic";
import { logger } from "@zerobyte/core/node";
import type {
	BackupRunPayload,
	RestoreRunPayload,
	FilesystemCommand,
	FilesystemCommandResult,
} from "@zerobyte/contracts/agent-protocol";
import { Data, Effect, Predicate } from "effect";
import { ServiceUnavailableError } from "http-errors-enhanced";
import { runEffectPromise, toMessage } from "../../utils/errors";
import { ResticNotDispatched, type ResticCommandRequest } from "./controller/restic-commands";
import { AGENT_OFFLINE_MESSAGE } from "./constants";
import { type AgentState, findAgentRuntimeState, getAgentRuntimeState } from "./helpers/runtime-state";
import {
	type BackupExecutionProgress,
	type BackupExecutionResult,
	type RestoreExecutionProgress,
	type RestoreExecutionResult,
} from "./controller/active-runs";
import { agentsService } from "./agents.service";

export type {
	BackupExecutionProgress,
	BackupExecutionResult,
	RestoreExecutionProgress,
	RestoreExecutionResult,
} from "./controller/active-runs";

type AgentRunBackupRequest = {
	scheduleId: number;
	payload: BackupRunPayload;
	signal: AbortSignal;
	onProgress: (progress: BackupExecutionProgress) => void;
};

type AgentStartRestoreRequest = {
	payload: RestoreRunPayload;
	signal: AbortSignal;
	onProgress: (progress: RestoreExecutionProgress) => void;
};

type AgentRestoreStartResult =
	{ status: "started"; result: Promise<RestoreExecutionResult> } | { status: "unavailable"; error: Error };

const mutateRemoteAgent = <A>(agentId: string, mutate: () => A | Promise<A>) =>
	runEffectPromise(
		Effect.tryPromise({ try: async () => mutate(), catch: (error) => error }).pipe(
			Effect.tap(() => agentManager.disconnectAgent(agentId)),
			Effect.uninterruptible,
		),
	);

const requestBackupCancellation = async (state: AgentState["Service"], agentId: string, scheduleId: number) => {
	const activeBackupRun = state.findBackup(scheduleId);
	if (!activeBackupRun) {
		return false;
	}

	if (activeBackupRun.cancellationRequested) {
		return true;
	}

	activeBackupRun.cancellationRequested = true;

	const cancelResult = await Effect.runPromise(
		state.controller.cancelBackup(agentId, {
			jobId: activeBackupRun.jobId,
			scheduleId: activeBackupRun.scheduleShortId,
		}),
	);

	if (cancelResult) return true;

	logger.warn(
		`Failed to send backup cancellation for ${activeBackupRun.jobId}; waiting for the agent to report its outcome`,
	);

	return false;
};

const requestRestoreCancellation = async (state: AgentState["Service"], agentId: string, restoreId: string) => {
	const activeRestoreRun = state.findRestore(restoreId);
	if (!activeRestoreRun) {
		return false;
	}

	if (activeRestoreRun.cancellationRequested) {
		return true;
	}

	activeRestoreRun.cancellationRequested = true;

	if (await Effect.runPromise(state.controller.cancelRestore(agentId, { restoreId }))) return true;

	logger.warn(`Failed to send restore cancellation for ${restoreId}; waiting for the agent to report its outcome`);
	return false;
};

export const getAgentController = () => findAgentRuntimeState()?.controller;

export class AgentUnavailable extends Data.TaggedError("AgentUnavailable")<{ message: string }> {}
export class AgentCommandFailed extends Data.TaggedError("AgentCommandFailed")<{ message: string }> {}

const isFilesystemCommandResult = <TName extends FilesystemCommand["name"]>(
	result: FilesystemCommandResult,
	name: TName,
): result is Extract<FilesystemCommandResult, { name: TName }> => result.name === name;

const runAgentFilesystemCommand = <TCommand extends FilesystemCommand>(
	agentId: string,
	organizationId: string,
	command: TCommand,
) =>
	Effect.gen(function* () {
		const dispatch = getAgentController()?.runFilesystemCommand(agentId, organizationId, command);
		const response = yield* (dispatch ?? Effect.succeed(null)).pipe(
			Effect.mapError((error) => new AgentCommandFailed({ message: toMessage(error) })),
		);

		if (!response) {
			return yield* Effect.fail(
				new AgentUnavailable({
					message: `Failed to send filesystem command ${command.name} to agent ${agentId}`,
				}),
			);
		}
		if (response.status === "error") return yield* Effect.fail(new AgentCommandFailed({ message: response.error }));
		if (!isFilesystemCommandResult<TCommand["name"]>(response.command, command.name)) {
			return yield* Effect.fail(
				new AgentCommandFailed({ message: `Unexpected agent response for ${command.name}` }),
			);
		}

		return response.command;
	});

const runAgentResticCommand = (agentId: string, request: ResticCommandRequest) =>
	Effect.suspend(() => {
		const controller = getAgentController();
		if (!controller) return Effect.fail(new ResticNotDispatched({ message: AGENT_OFFLINE_MESSAGE }));

		return controller
			.runResticCommand(agentId, request)
			.pipe(
				Effect.mapError((error) =>
					Predicate.isTagged(error, "AgentSessionClosed")
						? new ServiceUnavailableError(
								"The machine disconnected before Zerobyte received the result. Check the repository before trying again.",
							)
						: error,
				),
			);
	});

export const agentManager = {
	findRepositoryAgent: (targets: readonly AgentTarget[], backend: RepositoryBackend) =>
		getAgentController()?.findRepositoryAgent(targets, backend),
	isAgentReady: (agentId: string) => getAgentController()?.isReady(agentId) ?? false,
	runBackup: async (agentId: string, request: AgentRunBackupRequest) => {
		if (request.signal.aborted) {
			throw request.signal.reason || new Error("Operation aborted");
		}

		const state = getAgentRuntimeState();
		const completion = state.registerBackup({
			agentId,
			scheduleId: request.scheduleId,
			jobId: request.payload.jobId,
			scheduleShortId: request.payload.scheduleId,
			onProgress: request.onProgress,
		});

		try {
			if (!(await Effect.runPromise(state.controller.sendBackup(agentId, request.payload)))) {
				state.clearActiveBackupRun(request.payload.jobId);
				return {
					status: "unavailable",
					error: new Error(`Failed to send backup command to agent ${agentId}`),
				} satisfies BackupExecutionResult;
			}

			const cancelOnAbort = () => {
				const cancellation = requestBackupCancellation(state, agentId, request.scheduleId);
				void cancellation.catch((error) => {
					const message = toMessage(error);
					logger.warn(`Failed to request backup cancellation for ${request.payload.jobId}: ${message}`);
				});
			};
			request.signal.addEventListener("abort", cancelOnAbort, { once: true });
			if (request.signal.aborted) {
				cancelOnAbort();
			}

			return completion.finally(() => {
				request.signal.removeEventListener("abort", cancelOnAbort);
			});
		} catch (error) {
			state.clearActiveBackupRun(request.payload.jobId);
			throw error;
		}
	},
	cancelBackup: async (agentId: string, scheduleId: number) => {
		return requestBackupCancellation(getAgentRuntimeState(), agentId, scheduleId);
	},
	runFilesystemCommand: runAgentFilesystemCommand,
	runResticCommand: runAgentResticCommand,
	startRestore: async (agentId: string, request: AgentStartRestoreRequest): Promise<AgentRestoreStartResult> => {
		if (request.signal.aborted) {
			throw request.signal.reason || new Error("Operation aborted");
		}

		const state = getAgentRuntimeState();
		const completion = state.registerRestore({
			agentId,
			restoreId: request.payload.restoreId,
			onProgress: request.onProgress,
		});

		try {
			if (!(await Effect.runPromise(state.controller.sendRestore(agentId, request.payload)))) {
				state.clearActiveRestoreRun(request.payload.restoreId);
				return {
					status: "unavailable",
					error: new Error(`Failed to send restore command to agent ${agentId}`),
				};
			}

			const cancelOnAbort = () => {
				void requestRestoreCancellation(state, agentId, request.payload.restoreId);
			};
			request.signal.addEventListener("abort", cancelOnAbort, { once: true });
			if (request.signal.aborted) {
				cancelOnAbort();
			}

			return {
				status: "started",
				result: completion.finally(() => {
					request.signal.removeEventListener("abort", cancelOnAbort);
				}),
			};
		} catch (error) {
			state.clearActiveRestoreRun(request.payload.restoreId);
			throw error;
		}
	},
	cancelRestore: async (agentId: string, restoreId: string) => {
		return requestRestoreCancellation(getAgentRuntimeState(), agentId, restoreId);
	},
	disconnectAgent: (agentId: string) => getAgentController()?.disconnect(agentId) ?? Effect.succeed(false),
	deleteRemoteAgent: (organizationId: string, agentId: string) =>
		mutateRemoteAgent(agentId, () => agentsService.deleteRemoteAgent(organizationId, agentId)),
	rotateRemoteAgentToken: (organizationId: string, agentId: string) =>
		mutateRemoteAgent(agentId, () => agentsService.rotateRemoteAgentToken(organizationId, agentId)),
	revokeRemoteAgentToken: (organizationId: string, agentId: string) =>
		mutateRemoteAgent(agentId, () => agentsService.revokeRemoteAgentToken(organizationId, agentId)),
};
