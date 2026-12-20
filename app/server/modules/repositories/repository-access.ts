import { repositoryWithAccess, type AccessTransaction } from "~/server/db/repository-access";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "http-errors-enhanced";
import { isSharedRepositoryBackend, repositoryAgentIds } from "@zerobyte/contracts/backup-context";
import { and, eq, inArray } from "drizzle-orm";
import { repositoriesTable, repositoryAgentAccessTable as access, type Repository } from "~/server/db/schema";

import type { RepositoryBackend } from "@zerobyte/core/restic";
import { can } from "~/server/core/request-context";
import { db } from "~/server/db/db";
import { LOCAL_AGENT_ID } from "../agents/constants";

export const initialRepositoryAccess = (
	organizationId: string,
	backend: RepositoryBackend,
	agentId: string,
	requested?: string[],
) => {
	if (requested) {
		assertAccessPermission();
		validateRepositoryAccess(organizationId, backend, requested);
		return requested;
	}

	if (!isSharedRepositoryBackend(backend) || !can("agents.manage")) return [agentId];
	return enrolledRepositoryAgents(organizationId);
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

export const validateRepositoryAccess = (
	organizationId: string,
	backend: RepositoryBackend,
	ids: string[],
	existing: readonly string[] = [],
	reader: Pick<typeof db, "query"> = db,
) => {
	if (!isSharedRepositoryBackend(backend)) throw new BadRequestError("Only network repositories can share access.");
	if (!ids.length) throw new BadRequestError("Allow at least one machine to access this repository.");
	if (new Set(ids).size !== ids.length) throw new BadRequestError("Duplicate machine in repository access.");

	const remote = ids.filter((id) => id !== LOCAL_AGENT_ID);
	if (!remote.length) return;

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
};

export const assertAccessPermission = () => {
	if (!can("agents.manage")) throw new ForbiddenError("You cannot change repository access.");
};

type AccessRepository = Pick<Repository, "id" | "organizationId" | "type" | "provisioningId" | "allowedAgentIds">;

export const planRepositoryAccess = (reader: Pick<typeof db, "query">, repository: AccessRepository, ids: string[]) => {
	if (repository.provisioningId) throw new BadRequestError("Change repository access in provisioning.");
	const current = repository.allowedAgentIds;
	validateRepositoryAccess(repository.organizationId, repository.type, ids, current, reader);
	return {
		repositoryId: repository.id,
		grant: ids.filter((id) => !current.includes(id)),
		revoke: current.filter((id) => !ids.includes(id)),
	};
};

export const applyRepositoryAccess = (
	tx: AccessTransaction,
	{ repositoryId, grant, revoke }: ReturnType<typeof planRepositoryAccess>,
) => {
	if (revoke.length)
		tx.delete(access)
			.where(and(eq(access.repositoryId, repositoryId), inArray(access.agentId, revoke)))
			.run();
	if (grant.length)
		tx.insert(access)
			.values(grant.map((agentId) => ({ repositoryId, agentId })))
			.run();
};
