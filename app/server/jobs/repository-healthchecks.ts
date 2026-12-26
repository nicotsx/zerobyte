import { repositoryWithAccess } from "~/server/db/repository-access";
import type { Job, JobContext } from "../core/scheduler";
import { repositoriesService } from "../modules/repositories/repositories.service";
import { isRepositoryMachineOnline } from "../modules/repositories/repository-restic";
import { logger } from "@zerobyte/core/node";
import { db } from "../db/db";
import { withContext } from "../core/request-context";

export class RepositoryHealthCheckJob implements Job {
	readonly cron = "50 12 * * *";

	async run({ signal }: JobContext) {
		logger.debug("Running health check for all repositories...");

		const repositories = await db.query.repositoriesTable.findMany({
			...repositoryWithAccess,
			where: {
				AND: [{ OR: [{ status: "healthy" }, { status: "error" }] }, { autoCheckEnabled: true }],
			},
		});

		for (const repository of repositories) {
			if (signal.aborted) break;
			if (!isRepositoryMachineOnline(repository)) {
				logger.debug(
					`Skipping health check for repository ${repository.name}: no authorized machine is available`,
				);
				continue;
			}

			try {
				await withContext({ organizationId: repository.organizationId }, async () => {
					await repositoriesService.checkHealth(repository.shortId, signal);
				});
			} catch (error) {
				if (signal.aborted) break;
				logger.error(`Health check failed for repository ${repository.name}:`, error);
			}
		}

		return { done: true, timestamp: new Date() };
	}
}
