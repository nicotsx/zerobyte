import { BUILT_IN_LOCAL_AGENT_ID, isSharedRepositoryBackend } from "@zerobyte/contracts/backup-context";
import { type AccessTransaction, repositoryWithAccess, replaceRepositoryAccess } from "~/server/db/repository-access";
import { and, eq, or } from "drizzle-orm";
import { db } from "~/server/db/db";
import {
	agentsTable as agents,
	backupSchedulesTable as schedules,
	backupScheduleMirrorsTable as mirrors,
	repositoriesTable,
	volumesTable as volumes,
} from "~/server/db/schema";
import { enrolledRepositoryAgents } from "~/server/modules/repositories/repository-access";
import { toMessage } from "~/server/utils/errors";

const scheduledAgents = (tx: AccessTransaction, repositoryId: string, organizationId: string) => {
	const primary = repositoriesTable;
	const diskMirror = and(
		eq(mirrors.repositoryId, repositoryId),
		eq(primary.type, "local"),
		eq(primary.agentId, agents.id),
	);

	return tx
		.select({ agentId: agents.id })
		.from(schedules)
		.innerJoin(primary, eq(primary.id, schedules.repositoryId))
		.innerJoin(volumes, eq(volumes.id, schedules.volumeId))
		.innerJoin(agents, eq(agents.id, volumes.agentId))
		.leftJoin(mirrors, eq(mirrors.scheduleId, schedules.id))
		.where(
			and(
				or(eq(schedules.repositoryId, repositoryId), diskMirror),
				eq(schedules.organizationId, organizationId),
				eq(primary.organizationId, organizationId),
				eq(volumes.organizationId, organizationId),
				eq(agents.organizationId, organizationId),
				eq(agents.kind, "remote"),
			),
		)
		.all()
		.map(({ agentId }) => agentId);
};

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
				const scheduled = scheduledAgents(tx, id, organizationId);
				replaceRepositoryAccess(tx, repository, [...new Set([...ids, ...scheduled])]);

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
