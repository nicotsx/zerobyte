import { AsyncLocalStorage } from "node:async_hooks";
import { Layer, ManagedRuntime } from "effect";
import { getProcessSingleton } from "../utils/process-singleton";
import { AgentState, createAgentRuntimeState } from "../modules/agents/helpers/runtime-state";
import type { AgentConnections } from "../modules/agents/controller/layer";

type ApplicationLayer = Layer.Layer<AgentConnections, Error, AgentState>;

const createHost = () => {
	const bindings = new AsyncLocalStorage<AgentState["Service"]>();
	let agents = createAgentRuntimeState();

	const launch = (layer: ApplicationLayer) => {
		const state = agents;
		const run = <A>(work: () => A) => bindings.run(state, work);
		const runtime = ManagedRuntime.make(layer.pipe(Layer.provideMerge(Layer.succeed(AgentState, state))));
		const ready = run(() => runtime.context());

		return { runtime, ready, run, owners: 0 };
	};

	type Application = ReturnType<typeof launch>;
	let current: Application | undefined;
	let closing: Promise<void> | undefined;

	const dispose = (app: Application) => {
		closing ??= app
			.run(() => app.runtime.dispose())
			.finally(() => {
				agents = createAgentRuntimeState();
				current = undefined;
				closing = undefined;
			});
		return closing;
	};

	const acquire = async (layer: ApplicationLayer) => {
		while (closing) await closing;
		current ??= launch(layer);
		const app = current;
		app.owners++;

		try {
			await app.ready;
		} catch (error) {
			if (current === app) await dispose(app);
			throw error;
		}

		let released: Promise<void> | undefined;
		const release = () => {
			if (released) return released;

			app.owners--;
			released = app.owners === 0 ? dispose(app) : Promise.resolve();
			return released;
		};

		return { runtime: app.runtime, run: app.run, release };
	};

	return { acquire, agentState: () => bindings.getStore() ?? agents };
};

const host = () => getProcessSingleton("__zerobyteApplication", createHost);

export const acquireApplication = (layer: ApplicationLayer) => host().acquire(layer);
export const getAgentRuntimeState = () => host().agentState();
