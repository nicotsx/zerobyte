import { Effect } from "effect";
import { StorageDiscovery } from "~/server/modules/system/storage-discovery/service";

export const testStorageDiscovery = StorageDiscovery.of({
	capabilities: Effect.succeed({ rclone: false, sysAdmin: false }),
	rcloneRemotes: Effect.succeed([]),
});
