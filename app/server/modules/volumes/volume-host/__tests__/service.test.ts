import { Layer } from "effect";
import { expect, test, vi } from "vitest";
import { withContext } from "~/server/core/request-context";
import { createApplicationHost } from "~/server/runtime/application";
import { createTestVolume } from "~/test/helpers/volume";
import { volumeService } from "../../volume.service";
import { getVolumeHost, VolumeHost } from "../service";

test("managed operations use the injected host across module reloads and retain placement checks", async () => {
	const volume = await createTestVolume();
	const run = vi.fn<VolumeHost["Service"]["run"]>().mockResolvedValue({ status: "mounted" });
	const host = VolumeHost.of({
		run,
		testConnection: vi.fn(),
		cleanupDanglingMounts: vi.fn(),
		drainMountChanges: vi.fn(),
	});
	const layer = Layer.succeed(VolumeHost, host);
	const app = await createApplicationHost(layer).acquire();
	try {
		vi.resetModules();
		const reloaded = await import("../service");
		expect(await app.runPromise(VolumeHost)).toBe(host);
		expect(app.run(reloaded.getVolumeHost)).toBe(host);

		await app.run(() =>
			withContext({ organizationId: volume.organizationId }, async () => {
				await volumeService.checkHealth(volume.shortId);
				await expect(volumeService.ensureHealthyVolume({ ...volume, agentId: "other" })).rejects.toThrow(
					"Managed volume backends are owned by the controller",
				);
			}),
		);
		expect(run).toHaveBeenCalledExactlyOnceWith(volume, "checkHealth");
	} finally {
		await app.release();
	}
	expect(getVolumeHost).toThrow("Volume host is unavailable");
});
