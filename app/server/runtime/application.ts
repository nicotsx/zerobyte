import { Context, type Effect, type Layer, ManagedRuntime } from "effect";
import { AgentState, withAgentRuntime } from "../modules/agents/helpers/runtime-state";

export const createApplicationHost = <R>(layer: Layer.Layer<AgentState | R, Error>) => {
	const launch = () => {
		const runtime = ManagedRuntime.make(layer);
		const ready = runtime.context().then((context) => Context.get(context, AgentState));
		return { runtime, ready, owners: 0 };
	};

	type Application = ReturnType<typeof launch>;
	let current: Application | undefined;
	let closing: Promise<void> | undefined;

	const dispose = (app: Application) => {
		closing ??= app.runtime.dispose().finally(() => {
			current = undefined;
			closing = undefined;
		});
		return closing;
	};

	const acquire = async () => {
		while (closing) await closing.catch(() => undefined);
		current ??= launch();
		const app = current;
		app.owners++;

		let state: AgentState["Service"];
		try {
			state = await app.ready;
		} catch (error) {
			if (current === app) await dispose(app);
			throw error;
		}

		const run = <A>(work: () => A) => withAgentRuntime(state, work);
		const runPromise = <A, E>(effect: Effect.Effect<A, E, AgentState | R>) =>
			run(() => app.runtime.runPromise(effect));

		let released: Promise<void> | undefined;
		const release = () => {
			if (released) return released;
			app.owners--;
			released = app.owners === 0 ? run(() => dispose(app)) : Promise.resolve();
			return released;
		};

		return { run, runPromise, release };
	};

	return { acquire };
};
