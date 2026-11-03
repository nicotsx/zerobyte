import { config } from "~/server/core/config";
import { db } from "~/server/db/db";
import {
	assertSharedAgentAllowed,
	assertSharedBackupOptionsAllowed,
	validateSharedRepositoryExecution,
} from "~/server/lib/shared-instance-policy";

export async function assertSharedInstanceConfiguration() {
	if (!config.sharedInstance.enabled) return;

	if (!(await db.query.usersTable.findFirst({ where: { role: "admin" } }))) {
		throw new Error(
			"Create the instance administrator before enabling SHARED_INSTANCE and exposing public signup.",
		);
	}

	const volumes = await db.query.volumesTable.findMany();
	for (const volume of volumes) {
		if (volume.sourceKind !== "filesystem")
			throw new Error(
				"SHARED_INSTANCE cannot start with server-managed sources. Remove them before enabling shared mode.",
			);
		assertSharedAgentAllowed(volume.agentId);
	}

	for (const repository of await db.query.repositoriesTable.findMany()) {
		await validateSharedRepositoryExecution(repository.config, repository.agentId);
	}

	for (const schedule of await db.query.backupSchedulesTable.findMany()) {
		assertSharedBackupOptionsAllowed(schedule);
	}

	if ((await db.query.ssoProvider.findFirst()) || (await db.query.notificationDestinationsTable.findFirst())) {
		throw new Error(
			"SHARED_INSTANCE cannot start with organization identity providers or notification destinations. Remove them before enabling shared mode.",
		);
	}
}
