import { assertEditableRepositoryAccess, lastMachineConflict } from "./repository-access";
import { and, eq, inArray, sql } from "drizzle-orm";
import { BadRequestError, ConflictError, NotFoundError } from "http-errors-enhanced";
import { repoMutex } from "~/server/core/repository-mutex";
import { db } from "~/server/db/db";
import { repositoryWithAccess, type AccessTransaction } from "~/server/db/repository-access";
import { repositoriesTable, repositoryAgentAccessTable as access } from "~/server/db/schema";
import { cache, cacheKeys } from "~/server/utils/cache";
import { assertCanManageAgents } from "../agents/agent-authorization";
import type { AuthorizationGrant } from "../auth/authorization-grant";
import { LOCAL_AGENT_ID } from "../agents/constants";

type AccessChanges = { grant: string[]; revoke: string[] };

const loadRepositories = (reader: Pick<typeof db, "query">, organizationId: string, ids: string[]) => {
	if (new Set(ids).size !== ids.length) throw new BadRequestError("Duplicate repository in machine access.");
	const repositories = reader.query.repositoriesTable
		.findMany({
			...repositoryWithAccess,
			where: { organizationId, id: { in: ids } },
			columns: { id: true, shortId: true, organizationId: true, type: true, provisioningId: true },
		})
		.sync();
	if (repositories.length !== ids.length) throw new NotFoundError("Repository not found");
	for (const repository of repositories) assertEditableRepositoryAccess(repository);
	return repositories;
};

const grantRepositories = (tx: AccessTransaction, agentId: string, ids: string[]) => {
	if (!ids.length) return;
	tx.insert(access)
		.values(ids.map((repositoryId) => ({ repositoryId, agentId })))
		.run();
};

export const grantInitialRepositories = (
	tx: AccessTransaction,
	organizationId: string,
	agentId: string,
	repositoryIds: string[],
) => {
	if (!repositoryIds.length) return;
	loadRepositories(tx, organizationId, repositoryIds);
	grantRepositories(tx, agentId, repositoryIds);
};

export const assertMachineRemovableFromRepositories = (
	tx: AccessTransaction,
	organizationId: string,
	agentId: string,
) => {
	const disk = tx.query.repositoriesTable
		.findFirst({
			where: { organizationId, agentId },
			columns: { id: true },
		})
		.sync();
	if (disk) throw new ConflictError("Remove disk repositories before deleting this machine.");

	const assigned = tx
		.select({ id: access.repositoryId, explicitlyProvisioned: access.explicitlyProvisioned })
		.from(access)
		.innerJoin(repositoriesTable, eq(repositoriesTable.id, access.repositoryId))
		.where(and(eq(repositoriesTable.organizationId, organizationId), eq(access.agentId, agentId)))
		.all();
	if (!assigned.length) return;
	if (assigned.some((row) => row.explicitlyProvisioned)) {
		throw new ConflictError("Remove this machine from repository access in provisioning before deleting it.");
	}

	const repositoryIds = assigned.map((row) => row.id);
	const soleGrant = tx
		.select({ id: access.repositoryId })
		.from(access)
		.where(inArray(access.repositoryId, repositoryIds))
		.groupBy(access.repositoryId)
		.having(sql`count(*) = 1`)
		.get();
	if (soleGrant) throw lastMachineConflict();
};

export const changeAgentRepositories = async (
	authorization: AuthorizationGrant,
	agentId: string,
	{ grant, revoke }: AccessChanges,
	signal?: AbortSignal,
) => {
	const { organizationId } = authorization;
	const ids = [...grant, ...revoke];
	if (!ids.length) throw new BadRequestError("Select a repository to change.");
	const removals = new Set(revoke);
	const validate = (reader: Pick<typeof db, "query">) => {
		const agent = reader.query.agentsTable
			.findFirst({
				where:
					agentId === LOCAL_AGENT_ID
						? { id: agentId, kind: "local" }
						: { id: agentId, organizationId, kind: "remote" },
				columns: { id: true, revokedAt: true },
			})
			.sync();
		if (!agent) throw new NotFoundError("Machine not found");
		if (grant.length && agent.revokedAt !== null)
			throw new BadRequestError("Cannot grant access to a revoked machine.");

		const repositories = loadRepositories(reader, organizationId, ids);
		for (const repository of repositories) {
			const current = repository.allowedAgentIds;
			if (removals.has(repository.id)) {
				if (!current.includes(agentId))
					throw new ConflictError("Repository access changed. Reload and try again.");
				if (current.length === 1) throw lastMachineConflict();
			} else if (current.includes(agentId)) {
				throw new ConflictError("Repository access changed. Reload and try again.");
			}
		}
		return repositories;
	};

	const locks = validate(db).map((repository) => ({
		repository,
		type: "exclusive" as const,
		operation: "changeRepositoryAccess",
	}));
	await repoMutex.withMany(
		locks,
		async () => {
			db.transaction(
				(tx) => {
					assertCanManageAgents(authorization, tx);
					validate(tx);
					if (revoke.length)
						tx.delete(access)
							.where(and(eq(access.agentId, agentId), inArray(access.repositoryId, revoke)))
							.run();
					grantRepositories(tx, agentId, grant);
				},
				{ behavior: "immediate" },
			);
			for (const id of ids) cache.delByPrefix(cacheKeys.repository.all(id));
		},
		signal,
	);
};
