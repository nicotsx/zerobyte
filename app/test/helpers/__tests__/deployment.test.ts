import { getExecutionPlanner } from "~/server/execution/planner";
import { useControllerDeployment, withControllerDeployment } from "../deployment";
import { controllerPlanner, testPlanner } from "../execution-planner";
import { describe, expect, test } from "vitest";
import { getStorageDiscovery } from "~/server/modules/system/storage-discovery/service";
import { getVolumeHost, VolumeHost } from "~/server/modules/volumes/volume-host/service";
import { useBareDeployment, withTestService } from "../application-context";
import { createTestVolumeHost } from "../volume-host";

test("standard tests use a safe volume host and isolate scoped service overrides", async () => {
	const defaults = getVolumeHost();
	const storage = getStorageDiscovery();
	await expect(defaults.cleanupDanglingMounts()).rejects.toThrow("Unexpected volume operation");

	const host = createTestVolumeHost();
	await withTestService(VolumeHost, host, async () => {
		await Promise.resolve();
		expect(getVolumeHost()).toBe(host);
		expect(getStorageDiscovery()).toBe(storage);
	});
	expect(getVolumeHost()).toBe(defaults);
});

describe("bare deployment", () => {
	useBareDeployment();

	test("leaves services to the application under test", () => {
		expect(getExecutionPlanner).toThrow("ExecutionPlanner");
		expect(getVolumeHost).toThrow("Volume host is unavailable");
		expect(getStorageDiscovery).toThrow("Storage discovery is unavailable");
	});
});

test("a controller override cannot borrow the standard host or leak to another task", async () => {
	const result = withControllerDeployment(async () => {
		await Promise.resolve();
		expect(getVolumeHost).toThrow("Volume host is unavailable");
		expect(getExecutionPlanner()).toBe(controllerPlanner);
	});
	expect(getExecutionPlanner()).toBe(testPlanner);
	await result;
	expect(getExecutionPlanner()).toBe(testPlanner);
});

describe("controller deployment", () => {
	useControllerDeployment();

	test("provides the remote planner without managed storage", () => {
		expect(getExecutionPlanner()).toBe(controllerPlanner);
		expect(getStorageDiscovery()).toMatchObject({ managedVolumes: false, rcloneRemotes: null });
		expect(getVolumeHost).toThrow("Volume host is unavailable");
	});
});
