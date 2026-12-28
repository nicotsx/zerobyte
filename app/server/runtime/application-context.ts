import { AsyncLocalStorage } from "node:async_hooks";
import { Context, Effect } from "effect";
import { getProcessSingleton } from "../utils/process-singleton";

const bindings = getProcessSingleton("__zerobyteApplicationContext", () => ({
	local: new AsyncLocalStorage<Context.Context<never>>(),
	connections: undefined as Context.Context<never> | undefined,
}));

export const bindApplicationContext =
	(context: Context.Context<never>) =>
	<A>(work: () => A) =>
		bindings.local.run(context, work);

export const withoutApplicationContext = <A>(work: () => A) => bindings.local.exit(work);

export const currentApplicationContext = () => bindings.local.getStore() ?? bindings.connections ?? Context.empty();

// Nitro WebSocket upgrades run outside the HTTP binding. Only publish the connection layer's services.
export const publishConnectionContext = (context: Context.Context<never>) =>
	Effect.acquireRelease(
		Effect.suspend(() => {
			if (bindings.connections) return Effect.fail(new Error("An agent runtime is already active"));
			bindings.connections = context;
			return Effect.void;
		}),
		() =>
			Effect.sync(() => {
				bindings.connections = undefined;
			}),
	);
