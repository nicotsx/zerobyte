import {
	BUILT_IN_LOCAL_AGENT_ID,
	INVALID_AGENT_REPOSITORY_REASON,
	getBackupRepositoryCompatibility,
	getRepositoryLocation,
	isAgentDisk,
	hasServerAccess,
	repositoryAgentIds,
	isSharedRepositoryBackend,
	type RepositoryPlacement,
} from "@zerobyte/contracts/backup-context";
import { Data, Result } from "effect";

type OrganizationScope = { organizationId: string };
export type AgentTarget = OrganizationScope & { kind: "agent"; agentId: string };
export type ServerTarget = OrganizationScope & { kind: "server" };
type ManagedSource = OrganizationScope & { agentId: string; sourceKind: "managed" };
export type SourcePlacement = ManagedSource | (OrganizationScope & { agentId: string; sourceKind: "filesystem" });
export type ScopedRepository = OrganizationScope & RepositoryPlacement;

type ExecutionCapabilities = {
	builtInAgent: boolean;
	remoteAgents: boolean;
	localVolumeHost: boolean;
	serverRestic: boolean;
};

export class PlanningError extends Data.TaggedError("PlanningError")<{
	reason: "unsupported" | "ownership" | "incompatible" | "no-common-agent";
	message: string;
}> {}

const reject = (reason: PlanningError["reason"], message: string) =>
	Result.fail(new PlanningError({ reason, message }));

const server = (organizationId: string): ServerTarget => ({ kind: "server", organizationId });

export const createExecutionPlanner = (capabilities: ExecutionCapabilities) => {
	const agent = (organizationId: string, agentId: string): Result.Result<AgentTarget, PlanningError> => {
		if (agentId === BUILT_IN_LOCAL_AGENT_ID) {
			if (!capabilities.builtInAgent) return reject("unsupported", "The built-in agent is unavailable.");
		} else if (!capabilities.remoteAgents) {
			return reject("unsupported", "Remote agents are disabled on this instance.");
		}
		return Result.succeed({ kind: "agent", organizationId, agentId });
	};

	const volumeHost = (volume: ManagedSource) => {
		if (volume.agentId !== BUILT_IN_LOCAL_AGENT_ID) {
			return reject("incompatible", "Managed volume backends are owned by the controller");
		}
		if (!capabilities.localVolumeHost) return reject("unsupported", "Managed volumes require a local volume host.");
		return Result.succeed(server(volume.organizationId));
	};

	const source = (volume: SourcePlacement) =>
		Result.gen(function* () {
			if (volume.sourceKind === "managed") yield* volumeHost(volume);
			return yield* agent(volume.organizationId, volume.agentId);
		});

	const repository = (repo: ScopedRepository) =>
		Result.gen(function* () {
			const location = getRepositoryLocation(repo);
			if (!location) return yield* reject("incompatible", INVALID_AGENT_REPOSITORY_REASON);
			const ids = repositoryAgentIds(repo);
			const targets: AgentTarget[] = [];
			for (const id of ids.toSorted()) {
				const candidate = agent(repo.organizationId, id);
				if (Result.isFailure(candidate)) {
					if (ids.length === 1) return yield* Result.fail(candidate.failure);
					continue;
				}
				if (id === BUILT_IN_LOCAL_AGENT_ID) targets.unshift(candidate.success);
				else targets.push(candidate.success);
			}
			if (!targets.length) {
				return yield* reject("unsupported", "No authorized machine can access this repository.");
			}
			return targets;
		});

	const backup = (organizationId: string, volume: SourcePlacement, repo: ScopedRepository) =>
		Result.gen(function* () {
			if (volume.organizationId !== organizationId || repo.organizationId !== organizationId) {
				return yield* reject("ownership", "The source and repository must belong to the backup organization.");
			}
			const target = yield* source(volume);
			yield* repository(repo);
			const compatibility = getBackupRepositoryCompatibility(volume, repo);
			if (!compatibility.compatible) return yield* reject("incompatible", compatibility.reason);
			return target;
		});

	const restore = (repo: ScopedRepository, agentId: string) =>
		Result.gen(function* () {
			yield* repository(repo);
			if (isAgentDisk(repo) && agentId !== repo.agentId) {
				return yield* reject("incompatible", "Restore this repository on the machine that stores it.");
			}
			const compatibility = getBackupRepositoryCompatibility({ agentId }, repo);
			if (!compatibility.compatible) {
				return yield* reject(
					"incompatible",
					"This snapshot cannot be restored on the requested source machine. " + compatibility.reason,
				);
			}
			return yield* agent(repo.organizationId, agentId);
		});

	const mirror = (source: ScopedRepository & { id: string }, destination: ScopedRepository & { id: string }) =>
		Result.gen(function* () {
			if (source.organizationId !== destination.organizationId) {
				return yield* reject("ownership", "Mirror repositories must belong to the same organization");
			}
			if (source.id === destination.id)
				return yield* reject("incompatible", "Cannot add the primary repository as a mirror");
			if (isAgentDisk(destination)) {
				return yield* reject("incompatible", "Repositories stored on an agent cannot receive mirrors.");
			}
			const candidates = yield* repository(source);
			const destinationTargets = yield* repository(destination);
			const allowed = new Set(destinationTargets.map((target) => target.agentId));
			const common = candidates.filter((target) => allowed.has(target.agentId));
			if (!common.length) {
				if (!isSharedRepositoryBackend(destination.type) && !isSharedRepositoryBackend(source.type)) {
					return yield* reject(
						"incompatible",
						"Choose a network repository that the source machine can reach. Server disks and rclone are unavailable.",
					);
				}
				return yield* reject("no-common-agent", "No machine has access to both repositories.");
			}
			return common;
		});

	const serverOperation = (repo: ScopedRepository, operation: "download" | "console") =>
		Result.gen(function* () {
			yield* repository(repo);
			if (!hasServerAccess(repo)) {
				const reason = isAgentDisk(repo) ? "stored on another machine" : "without server access";
				const action = operation === "download" ? "Snapshot download is" : "Restic commands are";
				return yield* reject("incompatible", `${action} not available for repositories ${reason}.`);
			}
			if (!capabilities.serverRestic)
				return yield* reject("unsupported", "This operation requires Restic on the server.");
			return server(repo.organizationId);
		});

	const preflight = (sources: Iterable<SourcePlacement>, repositories: Iterable<ScopedRepository>) =>
		Result.gen(function* () {
			for (const volume of sources) yield* source(volume);
			for (const repo of repositories) yield* repository(repo);
		});

	return { backup, restore, repository, mirror, serverOperation, filesystem: agent, source, volumeHost, preflight };
};

export const executionPlanner = createExecutionPlanner({
	builtInAgent: true,
	remoteAgents: true,
	localVolumeHost: true,
	serverRestic: true,
});
