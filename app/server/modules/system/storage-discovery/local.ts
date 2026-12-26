import { Effect, Layer } from "effect";
import { detectCapabilities } from "./capabilities";
import { listRcloneRemotes } from "./rclone";
import { StorageDiscovery } from "./service";

export const localStorageDiscoveryLayer = Layer.effect(
	StorageDiscovery,
	Effect.gen(function* () {
		const capabilities = yield* Effect.cached(Effect.promise(detectCapabilities));
		return { managedVolumes: true, capabilities, rcloneRemotes: listRcloneRemotes };
	}),
);
