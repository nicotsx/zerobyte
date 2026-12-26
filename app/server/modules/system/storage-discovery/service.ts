import { Context, type Effect } from "effect";
import { currentApplicationContext } from "../../../runtime/application-context";

export class StorageDiscovery extends Context.Service<
	StorageDiscovery,
	{
		readonly managedVolumes: boolean;
		readonly capabilities: Effect.Effect<{ rclone: boolean; sysAdmin: boolean }>;
		readonly rcloneRemotes: null | Effect.Effect<{ name: string; type: string }[], Error>;
	}
>()("zerobyte/StorageDiscovery") {}

export const getStorageDiscovery = () => {
	const discovery = Context.getOrUndefined(currentApplicationContext(), StorageDiscovery);
	if (!discovery) throw new Error("Storage discovery is unavailable");
	return discovery;
};
