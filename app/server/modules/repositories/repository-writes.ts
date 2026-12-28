import { and, eq } from "drizzle-orm";
import type { db } from "~/server/db/db";
import { generateShortId } from "~/server/utils/id";
import { InternalServerError } from "http-errors-enhanced";
import { replaceRepositoryAccess, type AccessTransaction } from "~/server/db/repository-access";
import { repositoriesTable, type Repository, type RepositoryInsert } from "~/server/db/schema";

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

type ProvisionedRepositoryValues = Pick<
	RepositoryInsert,
	"name" | "organizationId" | "config" | "compressionMode" | "autoCheckEnabled"
> & {
	agentId: string;
	allowedAgentIds: string[];
	explicitlyProvisioned: boolean;
};

export const saveProvisionedRepository = (
	writer: typeof db | AccessTransaction,
	provisioningId: string,
	existing: Repository | undefined,
	values: ProvisionedRepositoryValues,
) =>
	writer.transaction((tx) => {
		const { allowedAgentIds, explicitlyProvisioned, ...fields } = values;
		const imported = fields.config.isExistingRepository;
		if (!existing) {
			return insertRepository(
				tx,
				{
					...fields,
					id: Bun.randomUUIDv7(),
					shortId: generateShortId(),
					provisioningId,
					status: imported ? "unknown" : "pendingInitialization",
				},
				allowedAgentIds,
				{ explicitlyProvisioned },
			);
		}

		const row = tx
			.update(repositoriesTable)
			.set({
				...fields,
				type: fields.config.backend,
				updatedAt: Date.now(),
				status: existing.status === "pendingInitialization" && imported ? "unknown" : undefined,
			})
			.where(
				and(eq(repositoriesTable.id, existing.id), eq(repositoriesTable.organizationId, fields.organizationId)),
			)
			.returning()
			.get();
		if (!row) throw new Error("Provisioned repository disappeared during synchronization");
		replaceRepositoryAccess(tx, row, allowedAgentIds, { explicitlyProvisioned });
		return { ...row, allowedAgentIds };
	});

export const deleteProvisionedRepository = (
	writer: Pick<typeof db, "delete">,
	organizationId: string,
	provisioningId: string,
) =>
	writer
		.delete(repositoriesTable)
		.where(
			and(
				eq(repositoriesTable.organizationId, organizationId),
				eq(repositoriesTable.provisioningId, provisioningId),
			),
		)
		.run();
