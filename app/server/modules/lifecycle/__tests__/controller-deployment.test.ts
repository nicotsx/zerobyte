import { useBareDeployment } from "~/test/helpers/application-context";
import { eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { createTestOrganization } from "~/test/helpers/organization";
import { config } from "../../../core/config";
import { db } from "../../../db/db";
import { agentsTable } from "../../../db/schema";
import { getDeploymentPolicy } from "../../../execution/deployment-policy";
import { getExecutionPlanner } from "../../../execution/planner";
import { getAgentRuntimeState } from "../../agents/helpers/runtime-state";
import { getVolumeHost } from "../../volumes/volume-host/service";
import { systemService } from "../../system/system.service";
import { acquireApplication } from "../bootstrap";

useBareDeployment();

test("a fresh controller starts with zero agents, shares the Nitro runtime and reloads offline machines", async () => {
	vi.stubEnv("ZEROBYTE_DEPLOYMENT_MODE", "controller");
	vi.stubEnv("ENABLE_REMOTE_AGENTS", "true");
	const initial = { mode: config.deploymentMode, remote: config.flags.enableRemoteAgents };
	config.deploymentMode = "controller";
	config.flags.enableRemoteAgents = true;
	await db.delete(agentsTable).where(eq(agentsTable.id, "local"));
	try {
		const first = await acquireApplication();
		try {
			expect(await db.query.agentsTable.findMany()).toEqual([]);
			expect(() => first.run(getVolumeHost)).toThrow("Volume host is unavailable");
			expect(first.run(getDeploymentPolicy).supportsMachine("local")).toBe(false);
			const { capabilities } = await first.run(systemService.getSystemInfo);
			expect(capabilities).toMatchObject({ volumeBackends: [], rclone: false, sysAdmin: false });
			expect(capabilities.repositoryBackends).toContain("local");
			expect(capabilities.repositoryBackends).not.toContain("rclone");
			const { id: organizationId } = await createTestOrganization();
			await db
				.insert(agentsTable)
				.values({ organizationId, kind: "remote", id: "nas", name: "NAS", status: "offline" });
			vi.resetModules();
			const reloaded = await import("../bootstrap");
			const runtime = await import("../../agents/helpers/runtime-state");
			const policy = await import("../../../execution/deployment-policy");
			const planner = await import("../../../execution/planner");
			const next = await reloaded.acquireApplication();
			try {
				expect(next.run(runtime.getAgentRuntimeState)).toBe(first.run(getAgentRuntimeState));
				expect(next.run(policy.getDeploymentPolicy)).toBe(first.run(getDeploymentPolicy));
				expect(next.run(planner.getExecutionPlanner)).toBe(first.run(getExecutionPlanner));
			} finally {
				await next.release();
			}
			config.deploymentMode = "standard";
			await expect(acquireApplication()).rejects.toThrow("Restart Zerobyte");
			config.deploymentMode = "controller";
		} finally {
			await first.release();
		}
		expect(getAgentRuntimeState).toThrow("Agent runtime is unavailable");
		const restarted = await acquireApplication();
		await restarted.release();
		expect(await db.query.agentsTable.findMany()).toMatchObject([{ id: "nas", status: "offline" }]);
	} finally {
		vi.unstubAllEnvs();
		config.deploymentMode = initial.mode;
		config.flags.enableRemoteAgents = initial.remote;
	}
});
