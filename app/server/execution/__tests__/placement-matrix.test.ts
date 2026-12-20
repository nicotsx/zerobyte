import { Array, Result } from "effect";
import { test, expect } from "vitest";
import { createExecutionPlanner, type ScopedRepository } from "../planner";

const machines = ["local", "nas", "desktop"];
const backends = {
	local: "server",
	rclone: "server",
	s3: "network",
	r2: "network",
	rest: "network",
	sftp: "network",
	azure: "network",
	gcs: "network",
} satisfies Record<ScopedRepository["type"], "server" | "network">;

const flags = [true, false];
const agents = Array.cartesianWith(flags, flags, (builtInAgent, remoteAgents) => ({ builtInAgent, remoteAgents }));
const services = Array.cartesianWith(flags, flags, (serverRestic, localVolumeHost) => ({
	serverRestic,
	localVolumeHost,
}));
const deployments = Array.cartesianWith(agents, services, (agent, service) => ({ ...agent, ...service }));
const organizations = ["org", "other"];
const ownership = Array.cartesian(organizations, organizations);
const types = Object.keys(backends) as ScopedRepository["type"][];
const repositories = Array.cartesianWith(machines, types, (agentId, type) => ({
	agentId,
	type,
	organizationId: "org",
}));

const reachable = (agentId: string, repo: ScopedRepository, serverRestic: boolean) => {
	if (repo.agentId !== "local") return repo.type === "local" && repo.agentId === agentId;
	return serverRestic && (agentId === "local" || backends[repo.type] === "network");
};

test.each(deployments)("placement with %j", (deployment) => {
	const planner = createExecutionPlanner(deployment);
	for (const agentId of machines) {
		const enabled = agentId === "local" ? deployment.builtInAgent : deployment.remoteAgents;
		const target = { kind: "agent", agentId, organizationId: "org" };
		for (const repo of repositories) {
			const available = enabled && reachable(agentId, repo, deployment.serverRestic);
			const restore = planner.restore(repo, agentId);
			expect(Result.getOrNull(restore), JSON.stringify({ agentId, repo })).toEqual(available ? target : null);

			for (const sourceKind of ["managed", "filesystem"] as const) {
				const supported = sourceKind === "filesystem" || (agentId === "local" && deployment.localVolumeHost);
				for (const [organizationId, repoOrg] of ownership) {
					const source = { agentId, organizationId, sourceKind };
					const repository = { ...repo, organizationId: repoOrg };
					const backup = planner.backup("org", source, repository);
					const owned = organizationId === "org" && repoOrg === "org";
					expect(Result.getOrNull(backup), JSON.stringify({ source, repository })).toEqual(
						available && supported && owned ? target : null,
					);
				}
			}
		}
	}
});
