import { serverHasRuntimeFeature } from "~/server/lib/permission-service";
import { runDbMigrations } from "../../db/db";
import { startAgentController, startLocalAgent, stopAgentController } from "../agents/agents-manager";
import { agentsService } from "../agents/agents.service";
import { runMigrations } from "./migrations";
import { prepareStartup, activateScheduledJobs } from "./startup";
import { Scheduler } from "../../core/scheduler";
import { assertInstanceSsoConfiguration } from "~/server/lib/auth/instance-sso";
import { assertSharedInstanceConfiguration } from "./shared-instance";

export const bootstrapApplication = async () => {
	const bootstrapStartedAt = Date.now();

	await runDbMigrations();
	await assertSharedInstanceConfiguration();
	await runMigrations();
	await assertInstanceSsoConfiguration();
	if (serverHasRuntimeFeature("localFilesystem")) await agentsService.ensureLocalAgent();
	await agentsService.markStaleRemoteAgentsOffline();

	try {
		await startAgentController();

		await prepareStartup(bootstrapStartedAt);

		if (serverHasRuntimeFeature("localFilesystem")) await startLocalAgent();
		await activateScheduledJobs();
	} catch (error) {
		try {
			await Scheduler.stop();
		} finally {
			await stopAgentController();
		}

		throw error;
	}
};
