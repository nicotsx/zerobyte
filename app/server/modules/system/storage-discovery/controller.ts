import { Effect, Layer } from "effect";
import { StorageDiscovery } from "./service";

export const controllerStorageDiscovery = StorageDiscovery.of({
	managedVolumes: false,
	capabilities: Effect.succeed({ rclone: false, sysAdmin: false }),
	rcloneRemotes: null,
});

export const controllerStorageDiscoveryLayer = Layer.succeed(StorageDiscovery, controllerStorageDiscovery);
