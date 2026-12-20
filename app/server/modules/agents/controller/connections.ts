import { Context } from "effect";
import type { AgentController } from "./server";

export class AgentConnections extends Context.Service<AgentConnections, AgentController>()(
	"zerobyte/AgentConnections",
) {}
