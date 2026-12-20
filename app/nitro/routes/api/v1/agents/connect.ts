import { defineWebSocketHandler } from "nitro";
import { getAgentController } from "../../../../../server/modules/agents/agents-manager";
import type { AgentController } from "../../../../../server/modules/agents/controller/registry";
import type { AgentConnectionData } from "../../../../../server/modules/agents/controller/connection";
import { authorizeRemoteAgentUpgrade } from "../../../../../server/modules/agents/helpers/auth";

type AgentPeerContext = AgentConnectionData & { socket: AgentController["socket"] };

const connection = (peer: { context: unknown }) => peer.context as AgentPeerContext;

export default defineWebSocketHandler({
	async upgrade(request) {
		const controller = getAgentController();
		if (!controller?.isRunning()) throw new Response("Agent controller unavailable", { status: 503 });

		const context = await authorizeRemoteAgentUpgrade(request);
		if (context instanceof Response) throw context;
		if (!controller.isRunning()) throw new Response("Agent controller unavailable", { status: 503 });

		return { context: { ...context, socket: controller.socket } };
	},
	open(peer) {
		const { socket, ...data } = connection(peer);
		return socket.open(data, peer);
	},
	message(peer, message) {
		const { socket, ...data } = connection(peer);
		return socket.message(data, peer, typeof message.rawData === "string" ? message.text() : null);
	},
	close(peer) {
		const { socket, ...data } = connection(peer);
		return socket.close(data);
	},
});
