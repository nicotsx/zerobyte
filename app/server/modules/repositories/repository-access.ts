import { repositoryWithAccess } from "~/server/db/repository-access";
import { ConflictError, ForbiddenError } from "http-errors-enhanced";
import { isSharedRepositoryBackend, repositoryAgentIds } from "@zerobyte/contracts/backup-context";
import { and, eq } from "drizzle-orm";
import { repositoriesTable, repositoryAgentAccessTable as access, type Repository } from "~/server/db/schema";

import type { RepositoryBackend } from "@zerobyte/core/restic";
import { can } from "~/server/core/request-context";
import { db } from "~/server/db/db";
import { LOCAL_AGENT_ID } from "../agents/constants";

export const defaultRepositoryAccess = (organizationId: string, backend: RepositoryBackend, agentId: string) => {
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
