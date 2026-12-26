import { AGENT_REPOSITORY_FOREIGN_SOURCE_REASON, getRepositoryLocation } from "@zerobyte/contracts/backup-context";
import { Result } from "effect";
import { describe, expect, test } from "vitest";
import { createExecutionPlanner, type ScopedRepository, type SourcePlacement } from "../planner";
import { requirePlan } from "../require-plan";
import {
	controllerPlanner as remoteOnly,
	controllerPolicy,
	localOnlyPolicy,
	testPolicy,
	localOnlyPlanner as localOnly,
	testPlanner as planner,
} from "~/test/helpers/execution-planner";

const organizationId = "org";
const folder = (agentId: string): SourcePlacement => ({ organizationId, agentId, sourceKind: "filesystem" });
const managed: SourcePlacement = { organizationId, agentId: "local", sourceKind: "managed" };
const repository = (type: ScopedRepository["type"], agentId = "local"): ScopedRepository => ({
	organizationId,
	agentId,
	allowedAgentIds: [agentId],
	type,
});
const agent = (agentId: string) => ({ kind: "agent", organizationId, agentId });
const server = { kind: "server", organizationId };

describe("execution targets", () => {
	test("managed shares mount on the server and back up through the built-in agent", () => {
		expect(requirePlan(planner.volumeHost(managed))).toEqual(server);
		expect(requirePlan(planner.backup(organizationId, managed, repository("local")))).toEqual(agent("local"));
		expect(Result.isFailure(planner.source({ ...managed, agentId: "nas" }))).toBe(true);
	});

	test.each(["s3", "r2", "rest", "sftp", "azure", "gcs"] as const)(
		"%s management runs on the built-in agent while data moves on the chosen agent",
		(backend) => {
			const repo = { ...repository(backend), allowedAgentIds: ["nas", "local", "desktop"] };
			expect(getRepositoryLocation(repo)).toEqual({ kind: "network", backend });
			expect(requirePlan(planner.repository(repo))).toEqual([agent("local"), agent("desktop"), agent("nas")]);
			expect(requirePlan(planner.serverOperation(repo, "download"))).toEqual(server);
			expect(requirePlan(planner.backup(organizationId, folder("nas"), repo))).toEqual(agent("nas"));
			expect(requirePlan(planner.restore(repo, "desktop"))).toEqual(agent("desktop"));
			expect(requirePlan(planner.restore(repo, "local"))).toEqual(agent("local"));
		},
	);

	test.each(["local", "rclone"] as const)("%s requires server access for backup and restore", (backend) => {
		const repo = { ...repository(backend), allowedAgentIds: ["nas", "local", "desktop"] };
		expect(Result.isFailure(planner.backup(organizationId, folder("nas"), repo))).toBe(true);
		expect(Result.isFailure(planner.restore(repo, "nas"))).toBe(true);
		expect(requirePlan(planner.backup(organizationId, folder("local"), repo))).toEqual(agent("local"));
	});

	test("an agent disk stays on its owner for every operation", () => {
		const disk = repository("local", "nas");
		expect(getRepositoryLocation(disk)).toEqual({ kind: "agent-disk", agentId: "nas" });
		expect(requirePlan(planner.repository(disk))).toEqual([agent("nas")]);
		expect(requirePlan(planner.backup(organizationId, folder("nas"), disk))).toEqual(agent("nas"));
		expect(requirePlan(planner.restore(disk, "nas"))).toEqual(agent("nas"));
		expect(Result.isFailure(planner.serverOperation(disk, "download"))).toBe(true);
		expect(Result.isFailure(planner.serverOperation(disk, "console"))).toBe(true);
		for (const other of ["local", "desktop"]) {
			expect(() => requirePlan(planner.backup(organizationId, folder(other), disk))).toThrow(
				AGENT_REPOSITORY_FOREIGN_SOURCE_REASON,
			);
			expect(Result.isFailure(planner.restore(disk, other))).toBe(true);
		}
	});

	test("mirroring runs on the primary repository owner and can only reach compatible destinations", () => {
		const disk = { id: "disk", ...repository("local", "nas") };
		const cloud = { id: "cloud", ...repository("s3"), allowedAgentIds: ["local", "nas"] };
		expect(requirePlan(planner.mirror(disk, cloud))).toEqual([agent("nas")]);
		expect(requirePlan(remoteOnly.mirror(disk, cloud, ["--pack-size 64"]))).toEqual([agent("nas")]);
		expect(requirePlan(planner.mirror(cloud, { id: "server", ...repository("local") }))).toEqual([agent("local")]);
		expect(Result.isFailure(planner.mirror(cloud, disk))).toBe(true);
		expect(Result.isFailure(planner.mirror(disk, { id: "server", ...repository("rclone") }))).toBe(true);
		expect(Result.isFailure(planner.mirror(disk, { ...cloud, organizationId: "other" }))).toBe(true);
	});

	test("rejects cross-organization resources even with matching agent IDs", () => {
		const source = folder("nas");
		const disk = repository("local", "nas");
		const foreign = { organizationId: "other" };
		expect(planner.backup(organizationId, { ...source, ...foreign }, disk)).toMatchObject({
			failure: { reason: "ownership" },
		});
		expect(planner.backup(organizationId, source, { ...disk, ...foreign })).toMatchObject({
			failure: { reason: "ownership" },
		});
	});

	test("rclone management requires the built-in agent", () => {
		const invalid = repository("rclone", "nas");
		expect(Result.isFailure(planner.repository(invalid))).toBe(true);
		expect(Result.isFailure(planner.backup(organizationId, folder("nas"), invalid))).toBe(true);
		expect(Result.isFailure(planner.restore(invalid, "nas"))).toBe(true);
	});
});

describe("installed execution capabilities", () => {
	test.each(["s3", "r2", "rest", "sftp", "azure", "gcs"] as const)(
		"%s management, backup and restore use independent targets without a built-in agent",
		(backend) => {
			const repo = { ...repository(backend), allowedAgentIds: ["one", "source"] };
			const source = folder("source");
			expect(getRepositoryLocation(repo)).toEqual({ kind: "network", backend });
			expect(Result.isSuccess(controllerPolicy.configuration.preflight([source], [repo]))).toBe(true);
			expect(requirePlan(remoteOnly.repository(repo))).toEqual([agent("one"), agent("source")]);
			expect(requirePlan(remoteOnly.backup(organizationId, source, repo))).toEqual(agent("source"));
			expect(requirePlan(remoteOnly.restore(repo, "source"))).toEqual(agent("source"));
			expect(Result.isFailure(remoteOnly.backup(organizationId, folder("other"), repo))).toBe(true);
			expect(Result.isFailure(remoteOnly.restore(repo, "other"))).toBe(true);
			const primary = { id: "primary", ...repo };
			expect(
				requirePlan(
					remoteOnly.mirror(primary, {
						id: "copy",
						...repository("rest"),
						allowedAgentIds: ["one", "other"],
					}),
				),
			).toEqual([agent("one")]);
			expect(Result.isFailure(planner.mirror(primary, { id: "separate", ...repository("rest") }))).toBe(true);
			expect(Result.isFailure(planner.mirror(primary, { id: "disk", ...repository("local") }))).toBe(true);
			expect(Result.isFailure(planner.serverOperation(repo, "download"))).toBe(true);
			expect(Result.isFailure(planner.serverOperation(repo, "console"))).toBe(true);
		},
	);

	test("preflights placements without requiring live connections or falling back to a different machine", () => {
		const disk = repository("local", "nas");
		expect(Result.isSuccess(controllerPolicy.configuration.preflight([folder("nas")], [disk]))).toBe(true);
		expect(requirePlan(remoteOnly.backup(organizationId, folder("nas"), disk))).toEqual(agent("nas"));
		expect(requirePlan(remoteOnly.restore(disk, "nas"))).toEqual(agent("nas"));
		expect(Result.isFailure(controllerPolicy.configuration.preflight([managed], []))).toBe(true);
		expect(Result.isFailure(controllerPolicy.configuration.preflight([folder("local")], []))).toBe(true);
		expect(Result.isFailure(controllerPolicy.configuration.preflight([], [repository("s3")]))).toBe(true);
		expect(Result.isFailure(remoteOnly.backup(organizationId, folder("nas"), repository("s3")))).toBe(true);
		expect(Result.isFailure(controllerPolicy.configuration.preflight([], [repository("local")]))).toBe(true);
		expect(Result.isFailure(remoteOnly.serverOperation(repository("s3"), "download"))).toBe(true);
	});

	test("repository management works with server Restic disabled", () => {
		const agents = createExecutionPlanner({
			...testPolicy,
			capabilities: { ...testPolicy.capabilities, serverRestic: false },
		});
		const repo = repository("s3");
		expect(requirePlan(agents.repository(repo))).toEqual([agent("local")]);
		expect(Result.isFailure(agents.serverOperation(repo, "console"))).toBe(true);
		expect(Result.isFailure(agents.serverOperation(repo, "download"))).toBe(true);
	});

	test("standard deployments can store remote placements without allowing remote execution", () => {
		const source = folder("nas");
		const disk = { id: "disk", ...repository("local", "nas") };
		const cloud = { id: "cloud", ...repository("s3"), allowedAgentIds: ["nas"] };
		const { configuration } = localOnlyPolicy;

		expect(Result.isSuccess(configuration.preflight([source], [disk, cloud]))).toBe(true);
		expect(Result.isSuccess(configuration.backup(organizationId, source, disk))).toBe(true);
		expect(Result.isSuccess(configuration.mirror(disk, cloud))).toBe(true);
		expect(Result.isFailure(configuration.backup(organizationId, folder("other"), disk))).toBe(true);
		expect(Result.isFailure(configuration.mirror(cloud, disk))).toBe(true);

		expect(Result.isFailure(localOnly.backup(organizationId, source, disk))).toBe(true);
		expect(Result.isFailure(localOnly.mirror(disk, cloud))).toBe(true);
		expect(Result.isFailure(localOnly.filesystem(organizationId, "nas"))).toBe(true);
		expect(Result.isFailure(localOnly.repository(repository("local", "nas")))).toBe(true);
		expect(Result.isFailure(localOnly.restore(repository("s3"), "nas"))).toBe(true);
		expect(Result.isSuccess(localOnlyPolicy.configuration.preflight([managed], [repository("local")]))).toBe(true);
	});
});
