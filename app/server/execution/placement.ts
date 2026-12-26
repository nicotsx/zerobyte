import {
	BUILT_IN_LOCAL_AGENT_ID,
	INVALID_AGENT_REPOSITORY_REASON,
	getBackupRepositoryCompatibility,
	getRepositoryLocation,
	isAgentDisk,
	repositoryAgentIds,
	isSharedRepositoryBackend,
	type RepositoryPlacement,
} from "@zerobyte/contracts/backup-context";
import { getCopyCompatibleCustomResticParams } from "@zerobyte/core/restic";
import { toMessage } from "@zerobyte/core/utils";
import { Data, Result } from "effect";

type OrganizationScope = { organizationId: string };
export type ManagedSource = OrganizationScope & { agentId: string; sourceKind: "managed" };
export type SourcePlacement = ManagedSource | (OrganizationScope & { agentId: string; sourceKind: "filesystem" });
export type ScopedRepository = OrganizationScope & RepositoryPlacement;

export class PlanningError extends Data.TaggedError("PlanningError")<{
	reason: "unsupported" | "ownership" | "incompatible" | "no-common-agent";
	message: string;
}> {}

export const reject = (reason: PlanningError["reason"], message: string) =>
	Result.fail(new PlanningError({ reason, message }));

export const placementRules = (supportsMachine: (agentId: string) => boolean, localVolumeHost: boolean) => {
	const machine = (agentId: string) => {
		if (supportsMachine(agentId)) return Result.succeed(agentId);
		return reject(
			"unsupported",
			agentId === BUILT_IN_LOCAL_AGENT_ID
				? "The built-in agent is unavailable."
				: "Remote agents are disabled on this instance.",
		);
	};

	const volumeHost = (volume: ManagedSource) => {
		if (volume.agentId !== BUILT_IN_LOCAL_AGENT_ID) {
			return reject("incompatible", "Managed volume backends are owned by the controller");
		}
		if (!localVolumeHost) return reject("unsupported", "Managed volumes require a local volume host.");
		return Result.succeed(undefined);
	};

	const source = (volume: SourcePlacement) =>
		Result.gen(function* () {
			if (volume.sourceKind === "managed") yield* volumeHost(volume);
			return yield* machine(volume.agentId);
		});

	const repository = (repo: ScopedRepository) =>
		Result.gen(function* () {
			const location = getRepositoryLocation(repo);
			if (!location) return yield* reject("incompatible", INVALID_AGENT_REPOSITORY_REASON);
			const ids = repositoryAgentIds(repo);
			if (ids.length === 1) return [yield* machine(ids[0])];
			const targets = ids.filter(supportsMachine);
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

	const mirrorOptions = (source: ScopedRepository, params?: string[] | null, target?: string) =>
		Result.gen(function* () {
			const builtIn = target ? target === BUILT_IN_LOCAL_AGENT_ID : supportsMachine(BUILT_IN_LOCAL_AGENT_ID);
			if (builtIn || !params?.length || !isSharedRepositoryBackend(source.type)) return;
			const flags = yield* Result.try({
				try: () => getCopyCompatibleCustomResticParams(params),
				catch: (error) => new PlanningError({ reason: "incompatible", message: toMessage(error) }),
			});
			if (flags.length) {
				return yield* reject(
					"unsupported",
					"Custom Restic copy options require the built-in machine. Remove these options from the schedule or run the copy on the built-in machine in standard mode.",
				);
			}
		});

	const mirror = (
		source: ScopedRepository & { id: string },
		destination: ScopedRepository & { id: string },
		params?: string[] | null,
	) =>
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
			const allowed = new Set(destinationTargets);
			const common = candidates.filter((target) => allowed.has(target));
			if (!common.length) {
				if (!isSharedRepositoryBackend(destination.type) && !isSharedRepositoryBackend(source.type)) {
					return yield* reject(
						"incompatible",
						"Choose a network repository that the source machine can reach. Server disks and rclone are unavailable.",
					);
				}
				return yield* reject("no-common-agent", "No machine has access to both repositories.");
			}
			yield* mirrorOptions(source, params);
			return common;
		});

	const preflight = (sources: Iterable<SourcePlacement>, repositories: Iterable<ScopedRepository>) =>
		Result.gen(function* () {
			for (const volume of sources) yield* source(volume);
			for (const repo of repositories) yield* repository(repo);
		});

	return { machine, source, volumeHost, repository, backup, mirror, mirrorOptions, preflight };
};
