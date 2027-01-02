import { getCopyCompatibleCustomResticParams } from "@zerobyte/core/restic/server";
import { isSharedRepositoryBackend } from "@zerobyte/contracts/backup-context";
import { getMirrorCredentialConflict } from "~/server/utils/backend-compatibility";
import type { AgentTarget, ExecutionPlanner } from "~/server/execution/planner";

import { ResticNotDispatched, type ResticCommandRequest } from "../../agents/controller/restic-commands";
import { z } from "zod";
import {
	lsResultSchema,
	snapshotInfoSchema,
	resticForgetResponseSchema,
	resticStatsSchema,
} from "@zerobyte/core/restic";
import { Effect } from "effect";
import type { ResticCommand } from "@zerobyte/contracts/agent-protocol";
import { LOCAL_AGENT_ID } from "../../agents/constants";
import { agentManager } from "../../agents/agents-manager";
import { assertAgentAccess } from "../repository-access";
import { prepareRepositoryExecution } from "../helpers/repository-execution";
import type { RepositoryExecution } from "./operations";
import type { Repository } from "~/server/db/schema";

const success = z.object({ success: z.boolean() });
const withMessage = success.extend({ message: z.string() });
const initResult = success.extend({ error: z.string().nullable() });
const checkResult = success
	.extend({ hasErrors: z.boolean(), output: z.string(), error: z.string().nullable() })
	.refine((result) => result.success !== result.hasErrors);
const forgetResult = success.extend({ data: resticForgetResponseSchema.nullable() });
const tagResult = success.extend({ changes: z.record(z.string(), z.string()) });
const repairResult = withMessage.extend({ output: z.string() });
const copyResult = z.object({ success: z.literal(true) });
const snapshotsResult = snapshotInfoSchema.array();

const prepare = (repository: Repository) =>
	Effect.tryPromise({
		try: () => prepareRepositoryExecution(repository),
		catch: () => new Error("Could not prepare repository credentials"),
	});

export const unavailableRepositoryAgent = () =>
	new ResticNotDispatched({
		message: "No authorized machine is available. Connect an authorized machine and try again.",
	});

const send = <T>(target: AgentTarget, request: Omit<ResticCommandRequest, "organizationId">, schema: z.ZodType<T>) =>
	Effect.gen(function* () {
		const response = yield* agentManager.runResticCommand(target.agentId, {
			organizationId: target.organizationId,
			...request,
		});
		const result = schema.safeParse(response);
		if (!result.success)
			return yield* Effect.fail(new Error("Invalid machine response for " + request.command.name));
		return result.data;
	});

const checkAccess = (repository: Repository, target: AgentTarget) =>
	Effect.try({
		try: () => assertAgentAccess(repository, target.agentId),
		catch: (error) => (error instanceof Error ? error : new Error("Could not verify repository access")),
	});

export const agentExecution = (
	repository: Repository,
	targets: AgentTarget[],
	planner: Pick<ExecutionPlanner["Service"], "mirror">,
): RepositoryExecution => {
	const dispatch = <T>(command: ResticCommand, schema: z.ZodType<T>, signal?: AbortSignal) =>
		Effect.gen(function* () {
			const execution = yield* prepare(repository);
			const target = agentManager.findRepositoryAgent(targets, repository.type);
			if (!target) return yield* Effect.fail(unavailableRepositoryAgent());
			yield* checkAccess(repository, target);
			return yield* send(target, { ...execution, command, signal }, schema);
		});

	return {
		init: () => dispatch({ name: "restic.init" }, initResult),
		snapshots: ({ tags, signal } = {}) => dispatch({ name: "restic.snapshots", tags }, snapshotsResult, signal),
		ls: (snapshotId, path, offset, limit) =>
			dispatch({ name: "restic.ls", snapshotId, path, offset, limit }, lsResultSchema),
		check: (signal) => dispatch({ name: "restic.check" }, checkResult, signal),
		forget: (retentionPolicy, { tag, dryRun, signal }) =>
			dispatch({ name: "restic.forget", retentionPolicy, tag, dryRun }, forgetResult, signal),
		deleteSnapshots: (snapshotIds) => dispatch({ name: "restic.deleteSnapshots", snapshotIds }, success),
		tagSnapshots: (snapshotIds, tags) => dispatch({ name: "restic.tagSnapshots", snapshotIds, tags }, tagResult),
		unlock: (signal) => dispatch({ name: "restic.unlock" }, withMessage, signal),
		repairIndex: (signal) => dispatch({ name: "restic.repairIndex" }, repairResult, signal),
		stats: () => dispatch({ name: "restic.stats" }, resticStatsSchema),
		copy: (destination, { tag, signal, snapshotIds, customResticParams, onMessage }) =>
			Effect.gen(function* () {
				const shared = yield* Effect.fromResult(planner.mirror(repository, destination));
				const reason = yield* Effect.tryPromise(() => getMirrorCredentialConflict(repository, destination));
				if (reason) return yield* Effect.fail(new Error(reason));

				const execution = yield* prepare(repository);
				const { repositoryConfig, runtime } = yield* prepare(destination);
				const target = agentManager.findRepositoryAgent(shared, repository.type);
				if (!target) return yield* Effect.fail(unavailableRepositoryAgent());
				const local = target.agentId === LOCAL_AGENT_ID;
				if (!local && !tag)
					return yield* Effect.fail(new Error("Agent mirrors require a backup schedule tag."));

				if (!local && isSharedRepositoryBackend(repository.type) && customResticParams?.length) {
					const flags = yield* Effect.try(() => getCopyCompatibleCustomResticParams(customResticParams));
					if (flags.length)
						return yield* Effect.fail(
							new Error(
								"Custom Restic copy options require the built-in machine. Grant it access to both repositories and ensure it is online.",
							),
						);
				}

				yield* checkAccess(repository, target);
				yield* checkAccess(destination, target);
				return yield* send(
					target,
					{
						...execution,
						signal,
						onMessage,
						command: {
							name: "restic.copy",
							destinationConfig: {
								...repositoryConfig,
								isExistingRepository: true,
								customPassword: runtime.password,
							},
							tag,
							snapshotIds: snapshotIds?.length ? snapshotIds : undefined,
							customResticParams: local ? customResticParams : undefined,
						},
					},
					copyResult,
				);
			}),
	};
};
