import { replaceRepositoryAccess } from "~/server/db/repository-access";
import { BUILT_IN_LOCAL_AGENT_ID, isSharedRepositoryBackend } from "@zerobyte/contracts/backup-context";
import { db } from "~/server/db/db";
import { faker } from "@faker-js/faker";
import { repositoriesTable, type RepositoryInsert } from "~/server/db/schema";
import { ensureTestOrganization, TEST_ORG_ID } from "./organization";
import { generateShortId } from "~/server/utils/id";

export const createTestRepository = async ({
	allowedAgentIds = [BUILT_IN_LOCAL_AGENT_ID],
	...overrides
}: Partial<RepositoryInsert> & { allowedAgentIds?: string[] } = {}) => {
	await ensureTestOrganization();

	const repository: RepositoryInsert = {
		id: faker.string.alphanumeric(6),
		name: faker.string.alphanumeric(10),
		shortId: generateShortId(),
		config: {
			path: `/var/lib/zerobyte/repositories/${faker.string.alphanumeric(8)}`,
			backend: "local",
		},
		type: "local",
		organizationId: TEST_ORG_ID,
		...overrides,
	};

	const data = await db.insert(repositoriesTable).values(repository).returning();
	const row = data[0];
	if (isSharedRepositoryBackend(row.type) && allowedAgentIds.length) {
		db.transaction((tx) => replaceRepositoryAccess(tx, row, allowedAgentIds));
	}
	return { ...row, allowedAgentIds: isSharedRepositoryBackend(row.type) ? allowedAgentIds : [] };
};
