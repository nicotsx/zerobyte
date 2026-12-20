import { isSharedRepositoryBackend } from "@zerobyte/contracts/backup-context";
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
