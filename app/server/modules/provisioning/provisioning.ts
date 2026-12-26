import { logger } from "@zerobyte/core/node";
import { Result } from "effect";
import { db } from "~/server/db/db";
import { repositoryWithAccess, type AccessTransaction } from "~/server/db/repository-access";
import type { Repository } from "~/server/db/schema";
import { deploymentIssues } from "~/server/execution/deployment-validation";
import { getDeploymentPolicy, type DeploymentPolicy } from "~/server/execution/deployment-policy";
import { toMessage } from "~/server/utils/errors";
import { LOCAL_AGENT_ID } from "../agents/constants";
import { provisionedRepositoryAccess } from "../repositories/repository-access";
import { saveProvisionedRepository, deleteProvisionedRepository } from "../repositories/repository-writes";
import { saveProvisionedVolume, deleteProvisionedVolume, volumeSourceFields } from "../volumes/volume-writes";
import { loadProvisionedResources, type ProvisionedResources } from "./provisioning-file";
export { provisionedResourcesSchema, readProvisionedResourcesFile } from "./provisioning-file";

const indexProvisioned = <T extends { organizationId: string; provisioningId: string | null }>(rows: T[]) => {
	const index = new Map(rows.map((row) => [JSON.stringify([row.organizationId, row.provisioningId]), row]));
	return (organizationId: string, provisioningId: string) =>
		index.get(JSON.stringify([organizationId, provisioningId]));
};

const planChanges = (resources: ProvisionedResources) => {
	const where = { provisioningId: { isNotNull: true } } as const;
	const findRepository = indexProvisioned(
		db.query.repositoriesTable.findMany({ where, ...repositoryWithAccess }).sync(),
	);

	const repositories = resources.repositories.map((repository) => {
		const { organizationId, id, name, config, compressionMode, autoCheckEnabled } = repository;
		const provisioningId = `provisioned:${organizationId}:${id}`;
		if (repository.delete) return { organizationId, provisioningId };
		const existing = findRepository(organizationId, provisioningId);
		try {
			const allowedAgentIds = provisionedRepositoryAccess(
				organizationId,
				config.backend,
				repository.allowedAgentIds,
				existing,
			);
			const values = {
				organizationId,
				name,
				config,
				compressionMode,
				autoCheckEnabled,
				agentId: LOCAL_AGENT_ID,
				allowedAgentIds,
				explicitlyProvisioned: repository.allowedAgentIds !== undefined,
			};
			return { organizationId, provisioningId, existing, values };
		} catch (cause) {
			throw new Error(`Repository "${name}" in organization ${organizationId}: ${toMessage(cause)}`, { cause });
		}
	});

	const volumes = resources.volumes.map((volume) => {
		const { organizationId, id, name } = volume;
		const provisioningId = `provisioned:${organizationId}:${id}`;
		if (volume.delete) return { organizationId, provisioningId };
		const source =
			volume.sourceKind === "filesystem"
				? volumeSourceFields(volume)
				: volumeSourceFields({ sourceKind: "managed", config: volume.config });
		const values = {
			organizationId,
			name,
			...source,
			autoRemount: volume.sourceKind === "filesystem" ? false : volume.autoRemount,
		};
		return { organizationId, provisioningId, values };
	});
	return { repositories, volumes };
};

type Changes = ReturnType<typeof planChanges>;
type Writer = typeof db | AccessTransaction;

const syncVolumes = (writer: Writer, changes: Changes) => {
	const findVolume = indexProvisioned(
		writer.query.volumesTable
			.findMany({
				where: { provisioningId: { isNotNull: true } },
				columns: { id: true, organizationId: true, provisioningId: true, sourceKind: true, status: true },
			})
			.sync(),
	);
	for (const { organizationId, provisioningId, values } of changes.volumes) {
		if (!values) deleteProvisionedVolume(writer, organizationId, provisioningId);
		else saveProvisionedVolume(writer, provisioningId, findVolume(organizationId, provisioningId), values);
	}
};

const syncRepositories = (writer: Writer, changes: Changes, pending: Repository[]) => {
	for (const { organizationId, provisioningId, existing, values } of changes.repositories) {
		if (!values) {
			deleteProvisionedRepository(writer, organizationId, provisioningId);
			continue;
		}
		const saved = saveProvisionedRepository(writer, provisioningId, existing, values);
		if (saved.status === "pendingInitialization") pending.push(saved);
	}
};

const applyAtomically = (policy: DeploymentPolicy["Service"], changes: Changes) =>
	db.transaction((tx) => {
		const staged: Repository[] = [];
		syncVolumes(tx, changes);
		syncRepositories(tx, changes, staged);
		const organizations = new Set([...changes.volumes, ...changes.repositories].map((row) => row.organizationId));
		const issues = [...organizations].flatMap((id) => deploymentIssues(policy, tx, id));
		if (issues.length) throw new Error(["Incompatible provisioning changes.", ...issues].join("\n"));
		return staged;
	});

const applyBestEffort = (policy: DeploymentPolicy["Service"], changes: Changes, pending: Repository[]) => {
	const sources = changes.volumes.flatMap(({ values }) => (values ? [values] : []));
	const repositories = changes.repositories.flatMap(({ values }) =>
		values ? [{ ...values, type: values.config.backend }] : [],
	);
	const plan = policy.configuration.preflight(sources, repositories);
	if (Result.isFailure(plan)) throw plan.failure;

	const results = [
		Result.try(() => syncVolumes(db, changes)),
		Result.try(() => syncRepositories(db, changes, pending)),
	];
	const errors = results.filter(Result.isFailure).map((result) => result.failure);
	if (errors.length === 1) throw errors[0];
	if (errors.length) throw new AggregateError(errors, errors.map(toMessage).join("; "));
};

export const syncProvisionedResources = async (filePath?: string, pending: Repository[] = []) => {
	if (!filePath) return;
	const resources = await loadProvisionedResources(filePath);
	const policy = getDeploymentPolicy();
	const changes = planChanges(resources);
	if (policy.provisioning === "atomic") pending.push(...applyAtomically(policy, changes));
	else applyBestEffort(policy, changes, pending);

	logger.info(
		`Synchronized ${resources.repositories.length} provisioned repositor${resources.repositories.length === 1 ? "y" : "ies"} and ${resources.volumes.length} provisioned volume${resources.volumes.length === 1 ? "" : "s"}`,
	);
};

export const syncStartupResources = async (filePath?: string) => {
	const pending: Repository[] = [];
	await syncProvisionedResources(filePath, pending).catch((error) => {
		if (getDeploymentPolicy().provisioning === "atomic") throw error;
		logger.error(`Provisioning sync failed: ${toMessage(error)}`);
	});
	return pending;
};
