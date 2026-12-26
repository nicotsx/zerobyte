import { aroundEach, vi } from "vitest";
import { localVolumeHost } from "~/server/modules/volumes/volume-host/local";
import { VolumeHost } from "~/server/modules/volumes/volume-host/service";
import { withTestService } from "./application-context";

export const withLocalVolumeHost = <A>(run: () => A) => withTestService(VolumeHost, localVolumeHost, run);

export const useLocalVolumeHost = () => aroundEach(withLocalVolumeHost);

export const createTestVolumeHost = () => ({
	volumePath: vi.fn<VolumeHost["Service"]["volumePath"]>(),
	executionSource: vi.fn<VolumeHost["Service"]["executionSource"]>(),
	restoreTarget: vi.fn<VolumeHost["Service"]["restoreTarget"]>(),
	run: vi.fn<VolumeHost["Service"]["run"]>(),
	testConnection: vi.fn<VolumeHost["Service"]["testConnection"]>(),
	cleanupDanglingMounts: vi.fn(async () => {}),
	drainMountChanges: vi.fn(async () => {}),
});
