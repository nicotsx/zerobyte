import { BUILT_IN_LOCAL_AGENT_ID, isSharedRepositoryBackend } from "@zerobyte/contracts/backup-context";
import { repositoryWithAccess, replaceRepositoryAccess } from "~/server/db/repository-access";
import { eq } from "drizzle-orm";
import { db } from "~/server/db/db";
import { repositoriesTable } from "~/server/db/schema";
import { enrolledRepositoryAgents } from "~/server/modules/repositories/repository-access";
import { toMessage } from "~/server/utils/errors";

const execute = async () => {
	try {
		db.transaction((tx) => {
			const repositories = tx.query.repositoriesTable
				.findMany({
					...repositoryWithAccess,
					columns: {
						id: true,
						organizationId: true,
						agentId: true,
						type: true,
						updatedAt: true,
					},
				})
				.sync();
			const grants = new Map<string, string[]>();

			for (const repository of repositories) {
				const { id, organizationId, type, updatedAt } = repository;
				if (!isSharedRepositoryBackend(type) || repository.allowedAgentIds.length) continue;

				const ids = grants.get(organizationId) ?? enrolledRepositoryAgents(organizationId, tx);
				grants.set(organizationId, ids);
				replaceRepositoryAccess(tx, repository, ids);
				if (repository.agentId !== BUILT_IN_LOCAL_AGENT_ID) {
					tx.update(repositoriesTable)
						.set({ agentId: BUILT_IN_LOCAL_AGENT_ID, updatedAt })
						.where(eq(repositoriesTable.id, id))
						.run();
				}
			}
		});
		return { success: true, errors: [] };
	} catch (error) {
		return { success: false, errors: [{ name: "repository_agent_access", error: toMessage(error) }] };
	}
};

export const v00012 = {
	execute,
	id: "00012-backfill-repository-access",
	type: "critical" as const,
};
