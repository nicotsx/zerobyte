import type { ListAgentsResponse } from "~/client/api-client/types.gen";
import { Badge } from "~/client/components/ui/badge";
import { getMachineStatus, machineStatusLabels } from "~/client/lib/machine-status";
import { cn } from "~/client/lib/utils";

type Agent = ListAgentsResponse[number];

export type MachinePresence = ReturnType<typeof getMachineStatus> | "pending";

const presenceDots: Record<MachinePresence, string> = {
	online: "bg-success",
	connecting: "animate-pulse bg-amber-500",
	degraded: "bg-amber-500",
	offline: "bg-muted-foreground/50",
	revoked: "bg-red-500",
	pending: "border border-muted-foreground",
};

const presenceLabels: Record<MachinePresence, string> = { ...machineStatusLabels, pending: "Not connected" };

/** A remote machine that has never checked in is still waiting for its first enrollment, not "offline". */
export const getMachinePresence = (agent: Agent): MachinePresence => {
	const status = getMachineStatus(agent);
	if (status === "offline" && agent.kind === "remote" && agent.lastSeenAt === null) return "pending";

	return status;
};

export function MachineStatusBadge({ agent }: { agent: Agent }) {
	const presence = getMachinePresence(agent);

	return (
		<Badge variant="outline" className="gap-1.5">
			<span className={cn("size-2 shrink-0 rounded-full", presenceDots[presence])} aria-hidden="true" />
			{presenceLabels[presence]}
		</Badge>
	);
}
