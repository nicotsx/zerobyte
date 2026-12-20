import { and, eq, inArray, sql } from "drizzle-orm";
import { ConflictError } from "http-errors-enhanced";
import type { AccessTransaction } from "~/server/db/repository-access";
import { repositoriesTable, repositoryAgentAccessTable as access } from "~/server/db/schema";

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
	if (soleGrant)
		throw new ConflictError("Grant another machine access to the repository before deleting this machine.");
};
