import { executionPlanner, type AgentTarget } from "~/server/execution/planner";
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

type SnapshotOptions = { tags?: string[]; signal?: AbortSignal };
type ForgetOptions = { tag: string; dryRun?: boolean; signal?: AbortSignal };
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

const checkedCopy =
	<A, E>(source: Repository, copy: (destination: Repository, options: CopyOptions) => Effect.Effect<A, E>) =>
	(destination: Repository, options: CopyOptions) =>
		Effect.gen(function* () {
			const reason = yield* Effect.tryPromise(() => getMirrorIncompatibility(source, destination));
			if (reason) return yield* Effect.fail(new Error(reason));
			return yield* copy(destination, options);
		});

const serverExecution = (repository: Repository) => {
	const { config, organizationId } = repository;
	return {
		init: () => restic.init(config, { organizationId }),
		snapshots: (options: SnapshotOptions = {}) => restic.snapshots(config, { ...options, organizationId }),
		ls: (snapshotId: string, path: string | undefined, offset: number, limit: number) =>
			restic.ls(config, snapshotId, path, { organizationId, offset, limit }),
		check: (signal?: AbortSignal) => restic.check(config, { organizationId, signal }),
		forget: (policy: RetentionPolicy, options: ForgetOptions) =>
			restic.forget(config, policy, { ...options, organizationId }),
		deleteSnapshots: (snapshotIds: string[]) => restic.deleteSnapshots(config, snapshotIds, { organizationId }),
		tagSnapshots: (snapshotIds: string[], tags: Tags) =>
			restic.tagSnapshots(config, snapshotIds, tags, { organizationId }),
		unlock: (signal?: AbortSignal) => restic.unlock(config, { organizationId, signal }),
		repairIndex: (signal: AbortSignal) => restic.repairIndex(config, { organizationId, signal }),
		stats: () => restic.stats(config, { organizationId }),
		copy: checkedCopy(repository, (destination, options) =>
			restic.copy(config, destination.config, { ...options, organizationId }),
		),
	};
};

const agentExecution = (repository: Repository, { agentId, organizationId }: AgentTarget) => {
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
		snapshots: ({ tags, signal }: SnapshotOptions = {}) =>
			remote({ name: "restic.snapshots", tags }, snapshotsResult, signal),
		ls: (snapshotId: string, path: string | undefined, offset: number, limit: number) =>
			remote({ name: "restic.ls", snapshotId, path, offset, limit }, lsResultSchema),
		check: (signal?: AbortSignal) => remote({ name: "restic.check" }, checkResult, signal),
		forget: (retentionPolicy: RetentionPolicy, { tag, dryRun, signal }: ForgetOptions) =>
			remote({ name: "restic.forget", retentionPolicy, tag, dryRun }, forgetResult, signal),
		deleteSnapshots: (snapshotIds: string[]) => remote({ name: "restic.deleteSnapshots", snapshotIds }, success),
		tagSnapshots: (snapshotIds: string[], tags: Tags) =>
			remote({ name: "restic.tagSnapshots", snapshotIds, tags }, tagResult),
		unlock: (signal?: AbortSignal) => remote({ name: "restic.unlock" }, withMessage, signal),
		repairIndex: (signal: AbortSignal) => remote({ name: "restic.repairIndex" }, repairResult, signal),
		stats: () => remote({ name: "restic.stats" }, resticStatsSchema),
		copy: checkedCopy(repository, (destination, { tag, signal, snapshotIds }) =>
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
		),
	};
};

export type RepositoryExecution = ReturnType<typeof serverExecution>;

export const withRepositoryRestic = <A, E>(
	repository: Repository,
	run: (ops: RepositoryExecution) => Effect.Effect<A, E>,
) =>
	Effect.gen(function* () {
		const target = yield* Effect.fromResult(executionPlanner.repository(repository));
		const ops = target.kind === "server" ? serverExecution(repository) : agentExecution(repository, target);
		return yield* run(ops);
	});
