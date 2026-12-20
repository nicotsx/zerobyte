import { logger } from "@zerobyte/core/node";
import { Effect } from "effect";
import { toMessage } from "../../../utils/errors";
import type { AgentConnectionData } from "./connection";
import type { AgentController } from "./registry";

export type AgentSocketHandler = Pick<AgentController, "isRunning" | "socket">;

type ListenerOptions = {
	getWorkerRetirement?: () => Effect.Effect<void> | undefined;
	port: number;
	path: string;
	authorize: (request: Request) => Promise<AgentConnectionData | Response>;
};

export const listenForAgents = (
	controller: AgentSocketHandler,
	{ port, path, authorize, getWorkerRetirement }: ListenerOptions,
) => {
	let stopped = false;
	const accepting = () => !stopped && controller.isRunning();
	const unavailable = () => new Response("Agent controller unavailable", { status: 503 });
	const { socket } = controller;

	const server = Bun.serve<AgentConnectionData>({
		hostname: "127.0.0.1",
		port,
		async fetch(request, server) {
			if (new URL(request.url).pathname !== path) return new Response("Not found", { status: 404 });
			if (!accepting()) return unavailable();

			const data = await authorize(request);
			if (data instanceof Response) return data;
			if (!accepting()) return unavailable();

			if (!server.upgrade(request, { data })) return new Response("WebSocket upgrade failed", { status: 400 });
		},
		websocket: {
			open: (ws) => socket.open(ws.data, ws, getWorkerRetirement?.()),
			message: (ws, message) => socket.message(ws.data, ws, typeof message === "string" ? message : null),
			close: (ws) => socket.close(ws.data),
		},
	});

	return {
		url: `ws://127.0.0.1:${server.port}${path}`,
		stop: () => {
			stopped = true;
			return server.stop(true);
		},
	};
};

export const scopedAgentListener = (listen: () => ReturnType<typeof listenForAgents>) =>
	Effect.acquireRelease(Effect.try({ try: listen, catch: (error) => new Error(toMessage(error)) }), (listener) =>
		Effect.tryPromise({ try: listener.stop, catch: toMessage }).pipe(
			Effect.catch((message) => logger.effect.error(`Failed to stop agent listener: ${message}`)),
		),
	);
