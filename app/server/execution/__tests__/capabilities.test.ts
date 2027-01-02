import { useBareDeployment } from "~/test/helpers/application-context";
import { Result } from "effect";
import { expect, test } from "vitest";
import { parseConfig } from "../../core/config";
import { createApplicationHost } from "../../runtime/application";
import { executionCapabilities } from "../capabilities";
import { createDeploymentPolicy } from "../deployment-policy";
import { deploymentLayer, getExecutionPlanner } from "../planner";

useBareDeployment();

const capabilities = (env: Record<string, string> = {}) =>
	executionCapabilities(parseConfig({ APP_SECRET: "a".repeat(32), BASE_URL: "http://localhost", ...env }));

test("standard deployment keeps local execution and respects remote agent availability", () => {
	const local = {
		mode: "standard",
		builtInAgent: true,
		localVolumeHost: true,
		serverRestic: true,
		remoteAgents: false,
	};
	expect(capabilities()).toEqual(local);
	expect(capabilities({ ENABLE_REMOTE_AGENTS: "true" })).toEqual({ ...local, remoteAgents: true });
	expect(capabilities({ ZEROBYTE_RUNTIME: "desktop", ENABLE_REMOTE_AGENTS: "true" })).toEqual(local);
});

test("controller deployment supports only remote execution", () => {
	expect(capabilities({ ZEROBYTE_DEPLOYMENT_MODE: "controller" })).toEqual({
		mode: "controller",
		builtInAgent: false,
		localVolumeHost: false,
		serverRestic: false,
		remoteAgents: true,
	});
});

test("concurrent applications resolve only their own execution planner", async () => {
	const acquire = (env: Record<string, string>) =>
		createApplicationHost(deploymentLayer(createDeploymentPolicy(capabilities(env)))).acquire();
	const standard = await acquire({});
	const controller = await acquire({ ZEROBYTE_DEPLOYMENT_MODE: "controller" });

	const canRunLocally = async () => {
		await Promise.resolve();
		return Result.isSuccess(getExecutionPlanner().filesystem("org", "local"));
	};
	try {
		expect(await Promise.all([standard.run(canRunLocally), controller.run(canRunLocally)])).toEqual([true, false]);
		expect(getExecutionPlanner).toThrow("ExecutionPlanner");
	} finally {
		await Promise.all([standard.release(), controller.release()]);
	}
});
