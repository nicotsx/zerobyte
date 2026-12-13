import { z } from "zod";
import { resticForgetResponseSchema, resticStatsSchema, type RetentionPolicy } from "@zerobyte/core/restic";
import { lsResultSchema, snapshotInfoSchema } from "@zerobyte/core/restic/server";
import { Effect } from "effect";
import { ServiceUnavailableError } from "http-errors-enhanced";
import type { ResticCommand } from "@zerobyte/contracts/agent-protocol";
import { agentManager } from "../agents/agents-manager";
import { AGENT_OFFLINE_MESSAGE, LOCAL_AGENT_ID } from "../agents/constants";
import { prepareRepositoryExecution } from "./helpers/repository-execution";
import { getMirrorIncompatibility } from "~/server/utils/backend-compatibility";
import { restic } from "~/server/core/restic";
import type { Repository } from "~/server/db/schema";

const success = z.object({ success: z.boolean() });
const withMessage = success.extend({ message: z.string() });
const initResult = success.extend({ error: z.string().nullable() });
const checkResult = success.extend({ hasErrors: z.boolean(), output: z.string(), error: z.string().nullable() });
const forgetResult = success.extend({ data: resticForgetResponseSchema.nullable() });
const tagResult = success.extend({ changes: z.record(z.string(), z.string()) });
const repairResult = withMessage.extend({ output: z.string() });
const snapshotsResult = snapshotInfoSchema.array();

type CopyOptions = Omit<Parameters<typeof restic.copy>[2], "organizationId">;
type Tags = Parameters<typeof restic.tagSnapshots>[2];

export const isRepositoryMachineOnline = (agentId: string) =>
	agentId === LOCAL_AGENT_ID || agentManager.isAgentReady(agentId);

export const assertAgentOnline = (agentId: string) => {
	if (!isRepositoryMachineOnline(agentId)) throw new ServiceUnavailableError(AGENT_OFFLINE_MESSAGE);
};

const prepare = (repository: Repository) =>
	Effect.tryPromise({
		try: () => prepareRepositoryExecution(repository),
		catch: () => new Error("Could not prepare repository credentials"),
	});

export const repositoryRestic = (repository: Repository) => {
	const { agentId, organizationId, config } = repository;
	const local = agentId === LOCAL_AGENT_ID;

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
		init: () => (local ? restic.init(config, { organizationId }) : remote({ name: "restic.init" }, initResult)),
		snapshots: ({ tags, signal }: { tags?: string[]; signal?: AbortSignal } = {}) =>
			local
				? restic.snapshots(config, { organizationId, tags, signal })
				: remote({ name: "restic.snapshots", tags }, snapshotsResult, signal),
		ls: (snapshotId: string, path: string | undefined, offset: number, limit: number) =>
			local
				? restic.ls(config, snapshotId, path, { organizationId, offset, limit })
				: remote({ name: "restic.ls", snapshotId, path, offset, limit }, lsResultSchema),
		check: (signal?: AbortSignal) =>
			local
				? restic.check(config, { organizationId, signal })
				: remote({ name: "restic.check" }, checkResult, signal),
		forget: (
			retentionPolicy: RetentionPolicy,
			{ tag, dryRun, signal }: { tag: string; dryRun?: boolean; signal?: AbortSignal },
		) =>
			local
				? restic.forget(config, retentionPolicy, { organizationId, tag, dryRun, signal })
				: remote({ name: "restic.forget", retentionPolicy, tag, dryRun }, forgetResult, signal),
		deleteSnapshots: (snapshotIds: string[]) =>
			local
				? restic.deleteSnapshots(config, snapshotIds, { organizationId })
				: remote({ name: "restic.deleteSnapshots", snapshotIds }, success),
		tagSnapshots: (snapshotIds: string[], tags: Tags) =>
			local
				? restic.tagSnapshots(config, snapshotIds, tags, { organizationId })
				: remote({ name: "restic.tagSnapshots", snapshotIds, tags }, tagResult),
		unlock: (signal?: AbortSignal) =>
			local
				? restic.unlock(config, { organizationId, signal })
				: remote({ name: "restic.unlock" }, withMessage, signal),
		repairIndex: (signal: AbortSignal) =>
			local
				? restic.repairIndex(config, { organizationId, signal })
				: remote({ name: "restic.repairIndex" }, repairResult, signal),
		stats: () =>
			local ? restic.stats(config, { organizationId }) : remote({ name: "restic.stats" }, resticStatsSchema),
		copy: (destination: Repository, options: CopyOptions) =>
			Effect.gen(function* () {
				if (destination.organizationId !== organizationId)
					return yield* Effect.fail(new Error("Mirror repositories must belong to the same organization"));
				const reason = yield* Effect.tryPromise(() => getMirrorIncompatibility(repository, destination));
				if (reason) return yield* Effect.fail(new Error(reason));
				if (local) return yield* restic.copy(config, destination.config, { ...options, organizationId });
				const { tag, signal, snapshotIds } = options;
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
