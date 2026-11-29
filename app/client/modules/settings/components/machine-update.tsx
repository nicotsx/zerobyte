import { ArrowUpCircle, ExternalLink, Loader2, OctagonAlert, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import type { ListAgentsResponse } from "~/client/api-client/types.gen";
import { Button } from "~/client/components/ui/button";
import { getRemoteUpdateTarget, isAgentUpdateActive } from "~/client/lib/agent-updates";
import { getMachineDisplayName } from "~/lib/machine-name";
import { MachineNotice } from "./machine-notice";

type Agent = ListAgentsResponse[number];
type UpdateRequest = NonNullable<Agent["update"]["request"]>;

function getRequestMessage(request: UpdateRequest) {
	const tag = request.targetTag;
	switch (request.status) {
		case "queued":
			return `Update to ${tag} queued. Waiting for the agent to check in.`;
		case "started":
			return `Update to ${tag} started. Zerobyte will confirm completion when the updated agent reconnects.`;
		case "failed":
			return `Update to ${tag} failed.`;
		case "completed":
			return `Update to ${tag} completed. The updated agent reconnected.`;
		case "superseded":
			return `Update to ${tag} was superseded.`;
	}
}

/**
 * Both notice branches render this at the same position, so React keeps one live region across polls
 * and a queued update that fails is announced instead of silently swapped in.
 */
function UpdateStatus({ children }: { children: ReactNode }) {
	return <output className="block space-y-1">{children}</output>;
}

export const hasUpdateNotice = (update: Agent["update"]) =>
	isAgentUpdateActive(update.request) || update.availability !== "none" || update.request?.status === "failed";

export function MachineUpdateNotice({
	agent,
	onRequest,
}: {
	agent: Agent;
	onRequest: (tag: string, trigger: HTMLButtonElement) => void;
}) {
	const { availability, delivery, targetTag, request } = agent.update;
	const machineName = getMachineDisplayName(agent.name);

	if (request && isAgentUpdateActive(request)) {
		return (
			<MachineNotice
				tone="info"
				icon={<Loader2 className="animate-spin" />}
				title={request.status === "queued" ? "Update queued" : "Update in progress"}
			>
				<UpdateStatus>
					<p>{getRequestMessage(request)}</p>
				</UpdateStatus>
			</MachineNotice>
		);
	}

	const failed = request?.status === "failed";
	if (availability === "none" && !failed) return null;

	const required = availability === "required";
	const remoteTarget = getRemoteUpdateTarget(agent.update);
	const manual = delivery === "manual";
	const retry = failed && request.targetTag === remoteTarget;
	const actionLabel = retry ? "Retry update" : "Update agent";

	let title = "Update available";
	let icon = <ArrowUpCircle />;
	if (required) {
		title = "Update required";
		icon = <OctagonAlert />;
	}
	if (failed) {
		title = "Update failed";
		icon = <TriangleAlert />;
	}

	let action = null;
	if (remoteTarget) {
		action = (
			<Button
				type="button"
				variant={required || failed ? "primary" : "outline"}
				size="sm"
				aria-label={`${actionLabel} for ${machineName}`}
				onClick={(event) => onRequest(remoteTarget, event.currentTarget)}
			>
				{actionLabel}
			</Button>
		);
	} else if (manual) {
		action = (
			<Button asChild variant="outline" size="sm">
				<a
					href="https://zerobyte.app/docs/guides/remote-agents#manual-updates"
					target="_blank"
					rel="noreferrer"
					aria-label={`How to update ${machineName} (opens in a new tab)`}
				>
					How to update
					<ExternalLink className="size-3" aria-hidden="true" />
				</a>
			</Button>
		);
	}

	return (
		<MachineNotice tone={required || failed ? "error" : "info"} icon={icon} title={title} action={action}>
			<UpdateStatus>
				{failed && <p>{getRequestMessage(request)}</p>}
				{required && <p>Backups from this machine are blocked until the agent is updated.</p>}
				{targetTag && manual && <p>Target version {targetTag}</p>}
				{targetTag && !manual && !failed && <p>Agent {targetTag} is ready to install.</p>}
			</UpdateStatus>
		</MachineNotice>
	);
}
