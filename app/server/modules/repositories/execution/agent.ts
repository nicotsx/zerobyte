import { getMirrorIncompatibility } from "~/server/utils/backend-compatibility";
import type { executionPlanner } from "~/server/execution/planner";
import type { AgentTarget } from "~/server/execution/planner";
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

export const agentExecution = (
	repository: Repository,
	{ agentId, organizationId }: AgentTarget,
	planner: Pick<typeof executionPlanner, "mirror">,
): RepositoryExecution => {
	const dispatch = <T>(
		command: ResticCommand,
		schema: z.ZodType<T>,
		signal?: AbortSignal,
		onMessage?: (message: string) => void,
	) =>
		Effect.gen(function* () {
			const execution = yield* prepare(repository);
			const response = yield* agentManager.runResticCommand(agentId, {
				organizationId,
				...execution,
				onMessage,
				command,
				signal,
			});
			const result = schema.safeParse(response);
			if (!result.success) return yield* Effect.fail(new Error("Invalid machine response for " + command.name));
			return result.data;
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
				const reason = yield* Effect.tryPromise(() =>
					getMirrorIncompatibility(repository, destination, planner),
				);
				if (reason) return yield* Effect.fail(new Error(reason));

				const { repositoryConfig, runtime } = yield* prepare(destination);
				const destinationConfig = {
					...repositoryConfig,
					isExistingRepository: true,
					customPassword: runtime.password,
				};

				const local = agentId === LOCAL_AGENT_ID;
				if (!local && !tag)
					return yield* Effect.fail(new Error("Agent mirrors require a backup schedule tag."));

				return yield* dispatch(
					{
						name: "restic.copy",
						destinationConfig,
						tag,
						snapshotIds: snapshotIds?.length ? snapshotIds : undefined,
						customResticParams: local ? customResticParams : undefined,
					},
					copyResult,
					signal,
					onMessage,
				);
			}),
	};
};
