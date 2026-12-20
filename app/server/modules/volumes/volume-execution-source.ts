import { Effect } from "effect";
import { ServiceUnavailableError } from "http-errors-enhanced";
import type { FilesystemCommand } from "@zerobyte/contracts/agent-protocol";
import type { FilesystemSource } from "@zerobyte/contracts/volumes";
import type { Volume } from "../../db/schema";
import { toMessage } from "../../utils/errors";
import { agentManager } from "../agents/agents-manager";
import { executionPlanner } from "~/server/execution/planner";
import { requirePlan } from "~/server/execution/require-plan";
import { getLocalFilesystemSource, getVolumePath } from "./helpers";

export const assembleVolumeExecutionSource = (volume: Volume): FilesystemSource => {
	if (volume.sourceKind === "filesystem") {
		return { rootId: volume.trustedRootId, relativePath: volume.relativePath };
	}
	requirePlan(executionPlanner.source(volume));

	return getLocalFilesystemSource(getVolumePath(volume));
};

export const runFilesystemCommand = <TCommand extends FilesystemCommand>(
	agentId: string,
	organizationId: string,
	command: TCommand,
) =>
	Effect.fromResult(executionPlanner.filesystem(organizationId, agentId)).pipe(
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
