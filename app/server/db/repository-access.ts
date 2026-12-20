import { eq, sql } from "drizzle-orm";
import { isSharedRepositoryBackend } from "@zerobyte/contracts/backup-context";
import type { db } from "./db";
import { repositoryAgentAccessTable as access, type repositoriesTable, type RepositoryRow } from "./schema";

export type AccessTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export const repositoryWithAccess = {
	extras: {
		allowedAgentIds: (repository: typeof repositoriesTable) =>
			sql`(select json_group_array(${access.agentId} order by ${access.agentId}) from ${access}
				where ${access.repositoryId} = ${repository.id})`.mapWith((value): string[] => JSON.parse(String(value))),
	},
};

export const replaceRepositoryAccess = (
	tx: AccessTransaction,
	repository: Pick<RepositoryRow, "id" | "type">,
	agentIds: readonly string[],
	{ explicitlyProvisioned = false } = {},
) => {
	const repositoryId = repository.id;
	tx.delete(access).where(eq(access.repositoryId, repositoryId)).run();
	if (!isSharedRepositoryBackend(repository.type)) return;
	if (!agentIds.length) throw new Error("A network repository requires at least one machine.");
	tx.insert(access)
		.values(agentIds.map((agentId) => ({ repositoryId, agentId, explicitlyProvisioned })))
		.run();
};
