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
const snapshotsResult = snapshotInfoSchema.array();

const prepare = (repository: Repository) =>
	Effect.tryPromise({
		try: () => prepareRepositoryExecution(repository),
		catch: () => new Error("Could not prepare repository credentials"),
	});

export const agentExecution = (
	repository: Repository,
	{ agentId, organizationId }: AgentTarget,
): RepositoryExecution => {
	const remote = <T>(command: ResticCommand, schema: z.ZodType<T>, signal?: AbortSignal) =>
		Effect.gen(function* () {
			const execution = yield* prepare(repository);
			const response = yield* agentManager.runResticCommand(agentId, {
				organizationId,
				...execution,
				command,
				signal,
			});
			const result = schema.safeParse(response);
			if (!result.success) return yield* Effect.fail(new Error("Invalid machine response for " + command.name));
			return result.data;
		});

	return {
		init: () => remote({ name: "restic.init" }, initResult),
		snapshots: ({ tags, signal } = {}) => remote({ name: "restic.snapshots", tags }, snapshotsResult, signal),
		ls: (snapshotId, path, offset, limit) =>
			remote({ name: "restic.ls", snapshotId, path, offset, limit }, lsResultSchema),
		check: (signal) => remote({ name: "restic.check" }, checkResult, signal),
		forget: (retentionPolicy, { tag, dryRun, signal }) =>
			remote({ name: "restic.forget", retentionPolicy, tag, dryRun }, forgetResult, signal),
		deleteSnapshots: (snapshotIds) => remote({ name: "restic.deleteSnapshots", snapshotIds }, success),
		tagSnapshots: (snapshotIds, tags) => remote({ name: "restic.tagSnapshots", snapshotIds, tags }, tagResult),
		unlock: (signal) => remote({ name: "restic.unlock" }, withMessage, signal),
		repairIndex: (signal) => remote({ name: "restic.repairIndex" }, repairResult, signal),
		stats: () => remote({ name: "restic.stats" }, resticStatsSchema),
		copy: (destination, { tag, signal, snapshotIds }) =>
			Effect.gen(function* () {
				if (!tag) return yield* Effect.fail(new Error("Agent mirrors require a backup schedule tag."));
				const { repositoryConfig, runtime } = yield* prepare(destination);
				const destinationConfig = {
					...repositoryConfig,
					isExistingRepository: true,
					customPassword: runtime.password,
				};
				return yield* remote(
					{
						name: "restic.copy",
						destinationConfig,
						tag,
						snapshotIds: snapshotIds?.length ? snapshotIds : undefined,
					},
					z.object({ success: z.literal(true) }),
					signal,
				);
			}),
	};
};
