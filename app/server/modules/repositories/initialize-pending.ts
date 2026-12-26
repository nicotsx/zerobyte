import { logger } from "@zerobyte/core/node";
import { hasServerAccess } from "@zerobyte/contracts/backup-context";
import { eq } from "drizzle-orm";
import { Effect, Predicate, Result } from "effect";
import { executionPlanner } from "~/server/execution/planner";
import { repoMutex } from "~/server/core/repository-mutex";
import { db } from "~/server/db/db";
import { repositoryWithAccess } from "~/server/db/repository-access";
import { repositoriesTable, type Repository } from "~/server/db/schema";
import { toMessage } from "~/server/utils/errors";
import type { AgentController } from "../agents/controller/registry";
import { withRepositoryRestic } from "./repository-restic";

export const needsInitialization = (repository: Repository) =>
	repository.provisioningId !== null &&
	!repository.config.isExistingRepository &&
	repository.status === "unknown" &&
	repository.lastChecked === null;

const recordInitialization = (repository: Repository, error: string | null) =>
	Effect.gen(function* () {
		const now = Date.now();
		yield* Effect.try(() =>
			db
				.update(repositoriesTable)
				.set({
					status: error === null ? "healthy" : "error",
					lastChecked: now,
					lastError: error,
					updatedAt: now,
				})
				.where(eq(repositoriesTable.id, repository.id))
				.run(),
		);
		if (error !== null)
			yield* logger.effect.error(`Provisioned repository ${repository.name} failed to initialize: ${error}`);
		return "done" as const;
	});

const initializeRepository = (candidate: Repository) =>
	Effect.gen(function* () {
		yield* repoMutex.acquireExclusiveScoped(candidate.id, "provision");
		const repository = yield* Effect.try(() =>
			db.query.repositoriesTable
				.findFirst({
					...repositoryWithAccess,
					where: {
						id: candidate.id,
						shortId: candidate.shortId,
						organizationId: candidate.organizationId,
						provisioningId: { isNotNull: true },
					},
				})
				.sync(),
		);
		if (!repository || !needsInitialization(repository)) return "done";

		return yield* withRepositoryRestic(repository, (ops) => ops.init()).pipe(
			Effect.catchDefect(Effect.fail),
			Effect.matchEffect({
				onFailure: (cause) => {
					if (Predicate.isTagged(cause, "ResticNotDispatched") && !hasServerAccess(repository))
						return Effect.succeed("wait" as const);
					return recordInitialization(repository, toMessage(cause));
				},
				onSuccess: (reply) => {
					const error = reply.success ? null : toMessage(reply.error || "Repository initialization failed");
					return recordInitialization(repository, error);
				},
			}),
		);
	}).pipe(
		Effect.scoped,
		Effect.catch((error) => logger.effect.error(`Failed to initialize ${candidate.name}: ${toMessage(error)}`)),
	);

export const startRepositoryInitialization = (
	controller: Pick<AgentController, "waitForRepositoryAgent">,
	provisioned: readonly Repository[],
) =>
	Effect.gen(function* () {
		for (const repository of provisioned) {
			if (!needsInitialization(repository)) continue;
			const initialize = initializeRepository(repository);
			if (hasServerAccess(repository)) {
				yield* initialize;
				continue;
			}

			const plan = executionPlanner.repository(repository);
			if (Result.isFailure(plan)) {
				yield* logger.effect.error(`Cannot initialize ${repository.name}: ${plan.failure.message}`);
				continue;
			}
			const run = Effect.gen(function* () {
				while (yield* controller.waitForRepositoryAgent(plan.success, repository.type)) {
					if ((yield* initialize) !== "wait") return;
				}
			});
			yield* Effect.forkScoped(run);
		}
	});
