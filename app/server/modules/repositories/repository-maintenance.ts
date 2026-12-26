import { ConflictError, NotFoundError } from "http-errors-enhanced";
import { repoMutex } from "~/server/core/repository-mutex";
import { db } from "~/server/db/db";
import { repositoryWithAccess } from "~/server/db/repository-access";
import type { Repository } from "~/server/db/schema";

export const assertMaintenanceAllowed = (repository: Repository) => {
	if (repository.status === "pendingInitialization") {
		throw new ConflictError("Wait for repository initialization to finish.");
	}
};

export const withRepositoryMaintenance = <A>(
	repository: Repository,
	operation: "check" | "doctor",
	run: (current: Repository) => Promise<A>,
	signal?: AbortSignal,
) =>
	repoMutex.withExclusive(
		repository,
		operation,
		async () => {
			const current = await db.query.repositoriesTable.findFirst({
				...repositoryWithAccess,
				where: { id: repository.id, organizationId: repository.organizationId },
			});
			if (!current) throw new NotFoundError("Repository not found");
			assertMaintenanceAllowed(current);
			return run(current);
		},
		signal,
	);
