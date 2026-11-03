import { Effect } from "effect";
import { sharedAgentDenial } from "~/server/lib/shared-instance-policy";
import { config } from "../../../core/config";
import { serverHasRuntimeFeature } from "../../../lib/permission-service";
import { REMOTE_AGENTS_UNAVAILABLE } from "../constants";
import { validateRemoteAgentToken, type AgentIdentity } from "./tokens";

export const REMOTE_AGENT_CONNECT_PATH = "/api/v1/agents/connect";

export const requireAgentAccess = (agentId: string) =>
	Effect.suspend(() => {
		const denial = sharedAgentDenial(agentId);
		return denial ? Effect.fail(denial) : Effect.void;
	});

export const getAgentBearerToken = (request: Request) =>
	/^Bearer ([^\s]+)$/.exec(request.headers.get("authorization") ?? "")?.[1] ?? null;

export const isSecureAgentRequest = (request: Request) => {
	const protocol = new URL(request.url).protocol;
	const forwardedProtocol = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
	const secureForwardedProtocol = forwardedProtocol === "https" || forwardedProtocol === "wss";

	return protocol === "https:" || protocol === "wss:" || (config.trustProxy && secureForwardedProtocol);
};

export const isAllowedAgentRequest = (request: Request) =>
	isSecureAgentRequest(request) || config.flags.allowInsecureAgentHttp || config.environment === "development";

export const authorizeRemoteAgentUpgrade = async (request: Request): Promise<AgentIdentity | Response> => {
	if (!serverHasRuntimeFeature("remoteAgents")) return new Response(REMOTE_AGENTS_UNAVAILABLE, { status: 503 });
	if (!isAllowedAgentRequest(request)) return new Response("TLS required", { status: 426 });

	const token = getAgentBearerToken(request);
	const identity = token ? await validateRemoteAgentToken(token) : null;

	return identity ?? new Response("Unauthorized", { status: 401 });
};
