import { InternalServerError } from "http-errors-enhanced";
import { replaceRepositoryAccess, type AccessTransaction } from "~/server/db/repository-access";
import { repositoriesTable, type RepositoryInsert } from "~/server/db/schema";

export const insertRepository = (
	tx: AccessTransaction,
	values: Omit<RepositoryInsert, "type">,
	allowedAgentIds: string[],
	options?: { explicitlyProvisioned: boolean },
) => {
	const row = tx
		.insert(repositoriesTable)
		.values({ ...values, type: values.config.backend })
		.returning()
		.get();
	if (!row) throw new InternalServerError("Failed to create repository");
	replaceRepositoryAccess(tx, row, allowedAgentIds, options);
	return { ...row, allowedAgentIds };
};
