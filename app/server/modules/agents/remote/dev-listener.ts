import { type AgentSocketHandler, listenForAgents } from "../controller/listener";
import { authorizeRemoteAgentUpgrade, REMOTE_AGENT_CONNECT_PATH } from "../helpers/auth";

export const listenForRemoteAgents = (controller: AgentSocketHandler, port: number) =>
	listenForAgents(controller, {
		port,
		path: REMOTE_AGENT_CONNECT_PATH,
		authorize: authorizeRemoteAgentUpgrade,
	});
