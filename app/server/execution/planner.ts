import {
	BUILT_IN_LOCAL_AGENT_ID,
	getBackupRepositoryCompatibility,
	isAgentDisk,
	hasServerAccess,
} from "@zerobyte/contracts/backup-context";
import { Context, Effect, Layer, Option, Result } from "effect";
import { currentApplicationContext } from "../runtime/application-context";
import { DeploymentPolicy } from "./deployment-policy";
import { reject, type ManagedSource, type SourcePlacement, type ScopedRepository } from "./placement";
export type { ScopedRepository, SourcePlacement, PlanningError } from "./placement";

type OrganizationScope = { organizationId: string };
export type AgentTarget = OrganizationScope & { kind: "agent"; agentId: string };
export type ServerTarget = OrganizationScope & { kind: "server" };
const server = (organizationId: string): ServerTarget => ({ kind: "server", organizationId });

const agent = (organizationId: string, agentId: string): AgentTarget => ({ kind: "agent", organizationId, agentId });

const targets = (organizationId: string, ids: string[]) => {
	const ordered = ids.toSorted();
	const local = ordered.indexOf(BUILT_IN_LOCAL_AGENT_ID);
	if (local > 0) ordered.unshift(...ordered.splice(local, 1));
	return ordered.map((id) => agent(organizationId, id));
};

export const createExecutionPlanner = ({ eligible, capabilities }: DeploymentPolicy["Service"]) => {
	const filesystem = (organizationId: string, agentId: string) =>
		Result.map(eligible.machine(agentId), (id) => agent(organizationId, id));
	const volumeHost = (volume: ManagedSource) =>
		Result.map(eligible.volumeHost(volume), () => server(volume.organizationId));
	const source = (volume: SourcePlacement) =>
		Result.map(eligible.source(volume), (id) => agent(volume.organizationId, id));
	const repository = (repo: ScopedRepository) =>
		Result.map(eligible.repository(repo), (ids) => targets(repo.organizationId, ids));
	const backup = (organizationId: string, volume: SourcePlacement, repo: ScopedRepository) =>
		Result.map(eligible.backup(organizationId, volume, repo), (id) => agent(organizationId, id));
	const mirror = (
		source: ScopedRepository & { id: string },
		destination: ScopedRepository & { id: string },
		params?: string[] | null,
	) => Result.map(eligible.mirror(source, destination, params), (ids) => targets(source.organizationId, ids));
	const mirrorOptions = (source: ScopedRepository, params: string[] | null | undefined, target: AgentTarget) =>
		eligible.mirrorOptions(source, params, target.agentId);

	const restore = (repo: ScopedRepository, agentId: string) =>
		Result.gen(function* () {
			yield* eligible.repository(repo);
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
			return yield* filesystem(repo.organizationId, agentId);
		});

	const serverOperation = (repo: ScopedRepository, operation: "download" | "console") =>
		Result.gen(function* () {
			yield* eligible.repository(repo);
			if (!hasServerAccess(repo)) {
				const reason = isAgentDisk(repo) ? "stored on another machine" : "without server access";
				const action = operation === "download" ? "Snapshot download is" : "Restic commands are";
				return yield* reject("incompatible", `${action} not available for repositories ${reason}.`);
			}
			if (!capabilities.serverRestic)
				return yield* reject("unsupported", "This operation requires Restic on the server.");
			return server(repo.organizationId);
		});

	const hasLocalAccess = (repo: ScopedRepository) => capabilities.builtInAgent && hasServerAccess(repo);
	return {
		hasLocalAccess,
		backup,
		restore,
		repository,
		mirror,
		mirrorOptions,
		serverOperation,
		filesystem,
		source,
		volumeHost,
	};
};

export class ExecutionPlanner extends Context.Service<ExecutionPlanner, ReturnType<typeof createExecutionPlanner>>()(
	"zerobyte/ExecutionPlanner",
) {}

export const getExecutionPlanner = () => Context.getUnsafe(currentApplicationContext(), ExecutionPlanner);

export const executionPlanner = Effect.serviceOption(ExecutionPlanner).pipe(
	Effect.map(Option.getOrElse(getExecutionPlanner)),
);

export const deploymentLayer = (policy: DeploymentPolicy["Service"]) =>
	Layer.merge(
		Layer.succeed(DeploymentPolicy, policy),
		Layer.succeed(ExecutionPlanner, createExecutionPlanner(policy)),
	);
