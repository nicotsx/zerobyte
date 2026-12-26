import { repositoryWithAccess } from "~/server/db/repository-access";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "http-errors-enhanced";
import { isSharedRepositoryBackend, repositoryAgentIds } from "@zerobyte/contracts/backup-context";
import { and, eq } from "drizzle-orm";
import { repositoriesTable, repositoryAgentAccessTable as access, type Repository } from "~/server/db/schema";

import type { RepositoryBackend } from "@zerobyte/core/restic";
import { can } from "~/server/core/request-context";
import { db } from "~/server/db/db";
import { deploymentIssues } from "~/server/execution/deployment-validation";
import { getDeploymentPolicy } from "~/server/execution/deployment-policy";
import { LOCAL_AGENT_ID } from "../agents/constants";

export const initialRepositoryAccess = (
	organizationId: string,
	backend: RepositoryBackend,
	agentId: string,
	requested?: string[],
) => {
	if (requested) {
		assertAccessPermission();
		return validateRepositoryAccess(organizationId, backend, requested);
	}

	if (!isSharedRepositoryBackend(backend)) return [agentId];
	if (!can("agents.manage")) {
		if (!getDeploymentPolicy().supportsMachine(agentId))
			throw new ForbiddenError("Ask an administrator to grant repository access.");
		return [agentId];
	}
	return defaultRepositoryAccess(organizationId);
};

export const enrolledRepositoryAgents = (organizationId: string, reader: Pick<typeof db, "query"> = db) => {
	const agents = reader.query.agentsTable
		.findMany({
			where: {
				organizationId,
				kind: "remote",
				revokedAt: { isNull: true },
				enrollmentExpiresAt: { isNull: true },
			},
			columns: { id: true },
		})
		.sync();
	return [LOCAL_AGENT_ID, ...agents.map((agent) => agent.id)];
};

export const defaultRepositoryAccess = (organizationId: string) => {
	const eligible = enrolledRepositoryAgents(organizationId).filter(getDeploymentPolicy().supportsMachine);
	if (!eligible.length) throw new BadRequestError("Enroll a machine before creating a network repository.");
	return eligible;
};

export const assertExpectedAccess = (current: readonly string[] | undefined, expected: readonly string[]) => {
	const ids = new Set(expected);
	if (!current || current.length !== expected.length || current.some((id) => !ids.has(id))) {
		throw new ConflictError("Repository access changed. Reload and try again.");
	}
};

export const assertRepositoryAccessUnchanged = (
	{ id, organizationId, type, allowedAgentIds }: Repository,
	database: Pick<typeof db, "query"> = db,
) => {
	if (!isSharedRepositoryBackend(type)) return;
	const current = database.query.repositoriesTable
		.findFirst({ where: { id, organizationId }, ...repositoryWithAccess, columns: { id: true } })
		.sync();
	assertExpectedAccess(current?.allowedAgentIds, allowedAgentIds);
};

export const assertAgentAccess = (repository: Repository, agentId: string) => {
	if (!repositoryAgentIds(repository).includes(agentId)) {
		throw new ForbiddenError("This machine does not have access to the repository.");
	}
	if (!isSharedRepositoryBackend(repository.type)) return;
	const grant = db
		.select({ agentId: access.agentId })
		.from(access)
		.innerJoin(repositoriesTable, eq(access.repositoryId, repositoriesTable.id))
		.where(
			and(
				eq(access.repositoryId, repository.id),
				eq(access.agentId, agentId),
				eq(repositoriesTable.organizationId, repository.organizationId),
			),
		)
		.get();
	if (!grant) throw new ConflictError("Repository access changed. Reload and try again.");
};

const assertSharedBackend = (backend: RepositoryBackend) => {
	if (!isSharedRepositoryBackend(backend)) throw new BadRequestError("Only network repositories can share access.");
};

export const validateRepositoryAccess = (
	organizationId: string,
	backend: RepositoryBackend,
	ids: string[],
	existing: readonly string[] = [],
) => {
	assertSharedBackend(backend);
	return validateMachineIds(db, organizationId, ids, existing);
};

const validateMachineIds = (
	reader: Pick<typeof db, "query">,
	organizationId: string,
	ids: string[],
	existing: readonly string[],
) => {
	if (!ids.length) throw new BadRequestError("Allow at least one machine to access this repository.");
	if (new Set(ids).size !== ids.length) throw new BadRequestError("Duplicate machine in repository access.");

	const { supportsMachine } = getDeploymentPolicy();
	if (ids.some((id) => !supportsMachine(id) && !existing.includes(id))) {
		throw new BadRequestError("This machine is unavailable in this deployment.");
	}

	if (!ids.some(supportsMachine)) throw lastMachineConflict();
	const preserveServer =
		!supportsMachine(LOCAL_AGENT_ID) && existing.includes(LOCAL_AGENT_ID) && !ids.includes(LOCAL_AGENT_ID);
	const grants = preserveServer ? [...ids, LOCAL_AGENT_ID] : ids;
	const remote = ids.filter((id) => id !== LOCAL_AGENT_ID);
	if (!remote.length) return grants;

	const agents = reader.query.agentsTable
		.findMany({
			where: { organizationId, kind: "remote", id: { in: remote } },
			columns: { id: true, revokedAt: true },
		})
		.sync();
	if (agents.length !== remote.length) throw new NotFoundError("Machine not found");
	if (agents.some((agent) => agent.revokedAt !== null && !existing.includes(agent.id))) {
		throw new BadRequestError("Cannot grant access to a revoked machine.");
	}
	return grants;
};

export const assertRepositoryDependencies = (reader: Pick<typeof db, "query">, organizationId: string) => {
	const policy = getDeploymentPolicy();
	if (policy.capabilities.mode === "standard") return;
	const issues = deploymentIssues(policy, reader, organizationId);
	if (issues.length) throw new ConflictError(issues.join("\n"));
};

export const assertAccessPermission = () => {
	if (!can("agents.manage")) throw new ForbiddenError("You cannot change repository access.");
};

type AccessRepository = Pick<Repository, "id" | "organizationId" | "type" | "provisioningId" | "allowedAgentIds">;

export const lastMachineConflict = () =>
	new ConflictError("Grant another machine access before removing the last machine.");

export const assertEditableRepositoryAccess = (repository: AccessRepository) => {
	if (repository.provisioningId) throw new BadRequestError("Change repository access in provisioning.");
	assertSharedBackend(repository.type);
};

export const validateAccessUpdate = (reader: Pick<typeof db, "query">, repository: AccessRepository, ids: string[]) => {
	assertEditableRepositoryAccess(repository);
	const current = repository.allowedAgentIds;
	if (!ids.length && current.length) throw lastMachineConflict();
	return validateMachineIds(reader, repository.organizationId, ids, current);
};

export const provisionedRepositoryAccess = (
	organizationId: string,
	backend: RepositoryBackend,
	requested: string[] | undefined,
	existing?: Repository,
) => {
	if (!isSharedRepositoryBackend(backend)) return [LOCAL_AGENT_ID];
	if (requested) {
		return validateRepositoryAccess(organizationId, backend, requested, existing?.allowedAgentIds);
	}
	if (existing && isSharedRepositoryBackend(existing.type)) return existing.allowedAgentIds;
	return defaultRepositoryAccess(organizationId);
};
