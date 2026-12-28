import { Effect } from "effect";
import { ServiceUnavailableError } from "http-errors-enhanced";
import type { FilesystemCommand } from "@zerobyte/contracts/agent-protocol";
import type { FilesystemSource } from "@zerobyte/contracts/volumes";
import type { Volume } from "../../db/schema";
import { toMessage } from "../../utils/errors";
import { agentManager } from "../agents/agents-manager";
import { executionPlanner, getExecutionPlanner } from "~/server/execution/planner";
import { requirePlan } from "~/server/execution/require-plan";
import { getVolumeHost } from "./volume-host/service";

export const assembleVolumeExecutionSource = (volume: Volume): FilesystemSource => {
	if (volume.sourceKind === "filesystem") {
		return { rootId: volume.trustedRootId, relativePath: volume.relativePath };
	}
	requirePlan(getExecutionPlanner().source(volume));

	return getVolumeHost().executionSource(volume);
};

export const runFilesystemCommand = <TCommand extends FilesystemCommand>(
	agentId: string,
	organizationId: string,
	command: TCommand,
) =>
	executionPlanner.pipe(
		Effect.flatMap((planner) => Effect.fromResult(planner.filesystem(organizationId, agentId))),
		Effect.flatMap((target) => agentManager.runFilesystemCommand(target.agentId, target.organizationId, command)),
		Effect.mapError(
			(error) => new ServiceUnavailableError(`Filesystem source is unavailable: ${toMessage(error)}`),
		),
	);

export type FilesystemExecution = typeof runFilesystemCommand;

export const probeSource = (agentId: string, organizationId: string, source: FilesystemSource) =>
	runFilesystemCommand(agentId, organizationId, { name: "filesystem.statfs", source }).pipe(
		Effect.map((command) => command.result),
	);
