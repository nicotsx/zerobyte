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
		expect(getVolumeHost).toThrow("Volume host is unavailable");
		expect(getStorageDiscovery).toThrow("Storage discovery is unavailable");
	});
});
