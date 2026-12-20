import { Effect } from "effect";
import type { AgentMessage } from "@zerobyte/contracts/agent-protocol";
import { logger } from "@zerobyte/core/node";
import { toMessage } from "@zerobyte/core/utils";
import type { ControllerCommandContext } from "../context";

export const progressReporter = (context: ControllerCommandContext) =>
	Effect.map(Effect.context<never>(), (services) => {
		const run = Effect.runPromiseWith(services);
		return (message: AgentMessage) => {
			void run(context.send(message)).catch((error) =>
				logger.error(`Failed to send progress: ${toMessage(error)}`),
			);
		};
	});
