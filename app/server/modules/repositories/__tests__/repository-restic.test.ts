import { INVALID_AGENT_REPOSITORY_REASON } from "@zerobyte/contracts/backup-context";
import { Effect, Result } from "effect";
import { expect, test, vi } from "vitest";
import { handleServiceError } from "~/server/utils/errors";
import { createTestRepository } from "~/test/helpers/repository";
import { db } from "~/server/db/db";
import { createDoctorCommand } from "../commands/doctor-command";
import { withRepositoryRestic } from "../repository-restic";

const invalidPlacement = () =>
	createTestRepository({
		agentId: "nas",
		type: "rest",
		config: { backend: "rest", url: "https://repository.example.test" },
	});

test("invalid placement fails through Effect before invoking a repository operation", async () => {
	const repository = await invalidPlacement();
	const run = vi.fn(() => Effect.void);
	const result = await Effect.runPromise(Effect.result(withRepositoryRestic(repository, run)));

	expect(run).not.toHaveBeenCalled();
	if (Result.isSuccess(result)) throw new Error("Expected planning to fail");
	expect(result.failure).toMatchObject({ _tag: "PlanningError", reason: "incompatible" });
	expect(handleServiceError(result.failure)).toEqual({ status: 400, message: INVALID_AGENT_REPOSITORY_REASON });
});

test("doctor records planning failures on each attempted step", async () => {
	const repository = await invalidPlacement();
	createDoctorCommand({ repository }).start();

	await vi.waitFor(async () => {
		const updated = await db.query.repositoriesTable.findFirst({ where: { id: repository.id } });
		expect(updated?.doctorResult?.steps).toMatchObject([
			{ step: "unlock", success: false, error: INVALID_AGENT_REPOSITORY_REASON },
			{ step: "check", success: false, error: INVALID_AGENT_REPOSITORY_REASON },
		]);
	});
});
