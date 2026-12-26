import { Effect } from "effect";
import { aroundEach } from "vitest";
import { StorageDiscovery } from "~/server/modules/system/storage-discovery/service";
import { withTestService } from "./application-context";

export const testStorageDiscovery = StorageDiscovery.of({
	capabilities: Effect.succeed({ rclone: false, sysAdmin: false }),
	rcloneRemotes: Effect.succeed([]),
});

export const useTestStorageDiscovery = () =>
	aroundEach((run) => withTestService(StorageDiscovery, testStorageDiscovery, run));
