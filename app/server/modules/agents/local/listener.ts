import type { Effect } from "effect";
import { type AgentSocketHandler, listenForAgents } from "../controller/listener";
import { getAgentBearerToken } from "../helpers/auth";
import { validateLocalAgentToken } from "../helpers/tokens";

export const listenForLocalAgent = (
	controller: AgentSocketHandler,
	getWorkerRetirement: () => Effect.Effect<void> | undefined,
) =>
	listenForAgents(controller, {
		port: 0,
		getWorkerRetirement,
		path: "/",
		async authorize(request) {
			const token = getAgentBearerToken(request);
			if (!token) return new Response("Missing token", { status: 401 });

			const identity = await validateLocalAgentToken(token);
			if (!identity) return new Response("Invalid or revoked token", { status: 401 });

			return { ...identity, id: Bun.randomUUIDv7() };
		},
	});
