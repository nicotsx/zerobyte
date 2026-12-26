import { isSharedRepositoryBackend, repositoryAgentIds } from "@zerobyte/contracts/backup-context";
import { Result } from "effect";
import { db } from "../../db/db";
import { repositoryWithAccess } from "../../db/repository-access";
import type { DeploymentPolicy } from "../../execution/deployment-policy";
import { LOCAL_AGENT_ID } from "../agents/constants";
import { runMigrations } from "./migrations";

export const readDeploymentResources = () =>
	db.transaction(({ query }) => ({
		organizations: query.organization.findMany({ columns: { id: true, name: true } }).sync(),
		machines: query.agentsTable
			.findMany({ where: { kind: "remote" }, columns: { id: true, organizationId: true } })
			.sync(),
		volumes: query.volumesTable
			.findMany({
				columns: {
					id: true,
					name: true,
					type: true,
					sourceKind: true,
					organizationId: true,
					agentId: true,
					provisioningId: true,
				},
			})
			.sync(),
		repositories: query.repositoriesTable
			.findMany({
				...repositoryWithAccess,
				columns: {
					id: true,
					name: true,
					type: true,
					organizationId: true,
					agentId: true,
					provisioningId: true,
				},
			})
			.sync(),
		schedules: query.backupSchedulesTable
			.findMany({
				columns: { id: true, name: true, organizationId: true, volumeId: true, repositoryId: true },
			})
			.sync(),
		mirrors: query.backupScheduleMirrorsTable
			.findMany({ columns: { scheduleId: true, repositoryId: true } })
			.sync(),
	}));

export const checkControllerDeployment = (
	policy: DeploymentPolicy["Service"],
	resources = readDeploymentResources(),
) => {
	const owners = new Map(resources.machines.map(({ id, organizationId }) => [id, organizationId]));
	const volumes = new Map(resources.volumes.map((volume) => [volume.id, volume]));
	const repositories = new Map(resources.repositories.map((repo) => [repo.id, repo]));
	const schedules = new Map(resources.schedules.map((schedule) => [schedule.id, schedule]));
	const organizations = new Map(resources.organizations.map(({ id, name }) => [id, name]));
	const issues: string[] = [];
	const report = (organizationId: string, resource: string, message: string) => {
		const name = organizations.get(organizationId) ?? organizationId;
		issues.push(`Organization ${JSON.stringify(name)} — ${resource}: ${message}`);
	};

	for (const volume of resources.volumes) {
		const source = `Source ${JSON.stringify(volume.name)} (${volume.type ?? volume.sourceKind})`;
		const plan = policy.configuration.source(volume);
		if (Result.isFailure(plan)) {
			report(
				volume.organizationId,
				source,
				`${plan.failure.message} Replace it with a filesystem source on a remote machine.`,
			);
		} else if (owners.get(volume.agentId) !== volume.organizationId) {
			report(volume.organizationId, source, "Choose a machine in this organization.");
		}
	}

	for (const repo of resources.repositories) {
		const label = `Repository ${JSON.stringify(repo.name)} (${repo.type})`;
		const plan = policy.configuration.repository(repo);
		if (Result.isFailure(plan)) {
			const action = isSharedRepositoryBackend(repo.type)
				? "Grant access to at least one remote machine."
				: "Move the repository to a remote disk or a supported network backend.";
			report(repo.organizationId, label, `${plan.failure.message} ${action}`);
		} else if (
			repositoryAgentIds(repo).some((id) => id !== LOCAL_AGENT_ID && owners.get(id) !== repo.organizationId)
		) {
			report(repo.organizationId, label, "Choose only machines in this organization.");
		}
	}

	for (const schedule of resources.schedules) {
		const volume = volumes.get(schedule.volumeId);
		const repository = repositories.get(schedule.repositoryId);
		const label = `Schedule ${JSON.stringify(schedule.name)}`;
		if (!volume || !repository) {
			report(schedule.organizationId, label, "Select an existing source and repository.");
			continue;
		}
		const plan = policy.configuration.backup(schedule.organizationId, volume, repository);
		if (Result.isFailure(plan)) report(schedule.organizationId, label, plan.failure.message);
	}

	for (const mirror of resources.mirrors) {
		const schedule = schedules.get(mirror.scheduleId);
		const destination = repositories.get(mirror.repositoryId);
		const source = schedule && repositories.get(schedule.repositoryId);
		const label = `Mirror ${JSON.stringify(destination?.name ?? mirror.repositoryId)} of schedule ${JSON.stringify(schedule?.name ?? mirror.scheduleId)}`;
		if (!schedule || !source || !destination) {
			report(
				schedule?.organizationId ?? destination?.organizationId ?? "unknown",
				label,
				"Select an existing schedule and repository.",
			);
			continue;
		}
		const plan = policy.configuration.mirror(source, destination);
		if (Result.isFailure(plan)) {
			const reason =
				plan.failure.reason === "no-common-agent"
					? `Grant the same remote machine access to both ${JSON.stringify(source.name)} and ${JSON.stringify(destination.name)}.`
					: plan.failure.message;
			report(schedule.organizationId, label, reason);
		}
	}

	if (issues.length) {
		throw new Error(
			["Cannot start in controller mode.", ...issues, "Restart in standard mode to resolve these issues."].join(
				"\n",
			),
		);
	}
};

export const prepareControllerDatabase = async (policy: DeploymentPolicy["Service"]) => {
	await runMigrations("controller");
	checkControllerDeployment(policy);
};
