import {
	Database,
	Clock,
	FolderPlus,
	Lock,
	MoreHorizontal,
	RotateCw,
	ShieldOff,
	Trash2,
	TriangleAlert,
} from "lucide-react";
import { Link } from "@tanstack/react-router";
import { useRef, type ReactNode } from "react";
import type { ListAgentsResponse } from "~/client/api-client/types.gen";
import { TimeAgo } from "~/client/components/time-ago";
import { Badge } from "~/client/components/ui/badge";
import { Button } from "~/client/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "~/client/components/ui/dropdown-menu";
import { getMachineUpdate } from "~/client/lib/agent-updates";
import { cn } from "~/client/lib/utils";
import { getMachineDisplayName } from "~/lib/machine-name";
import { connectionLink } from "./machine-links";
import { MachineNotice } from "./machine-notice";
import { getMachinePresence, MachineStatusBadge } from "./machine-status-indicator";
import { hasUpdateNotice, MachineUpdateNotice } from "./machine-update";

type Agent = ListAgentsResponse[number];

export type MachineAction = "revoke" | "delete";

/** Shared by the row and the list's column header so they always line up. */
export const machineGridColumns = "lg:grid-cols-[minmax(0,1.4fr)_10rem_minmax(0,1fr)_minmax(0,1.6fr)_4rem]";

function Cell({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
	return (
		<div className={cn("min-w-0", className)}>
			<dt className="mb-1 text-xs text-muted-foreground lg:sr-only">{label}</dt>
			<dd className="min-w-0 text-sm">{children}</dd>
		</div>
	);
}

export function AllowedLocations({ agent }: { agent: Agent }) {
	const roots = agent.capabilities.trustedRoots;
	const label = getMachinePresence(agent) === "online" ? "Allowed locations" : "Allowed locations (last reported)";

	if (roots.length === 0) return <span className="text-muted-foreground">None</span>;

	return (
		<ul className="flex min-w-0 flex-wrap gap-1.5" aria-label={label}>
			{roots.map((root, index) => (
				<li key={`${root.id}-${index}`} className="flex max-w-full">
					<Badge
						variant={root.canBackup ? "secondary" : "outline"}
						className={cn("max-w-full shrink", { "text-muted-foreground": !root.canBackup })}
					>
						{!root.canBackup && <Lock aria-hidden="true" />}
						<span className="truncate">{root.label}</span>
						<span className="sr-only">{root.canBackup ? ", backup allowed" : ", backup blocked"}</span>
					</Badge>
				</li>
			))}
		</ul>
	);
}

export function MachineRow({
	agent,
	onAction,
	onRepositoryAccess,
	onUpdate,
}: {
	agent: Agent;
	onUpdate: (agent: Agent, tag: string, trigger: HTMLButtonElement) => void;
	onRepositoryAccess?: (agent: Agent, trigger: HTMLButtonElement) => void;
	onAction: (action: MachineAction, agent: Agent, trigger: HTMLElement) => void;
}) {
	const actionsTriggerRef = useRef<HTMLButtonElement>(null);

	const capabilities = agent.capabilities;
	const presence = getMachinePresence(agent);
	const isLocal = agent.kind === "local";
	const machineName = getMachineDisplayName(agent.name);
	const update = getMachineUpdate(agent);
	const isInsecure = !isLocal && capabilities.connectionSecurity === "insecure";
	const reportsLocations = !isLocal && presence !== "pending";
	const subtitle = isLocal ? "This Zerobyte server" : capabilities.hostname;

	const select = (action: MachineAction, trigger: HTMLElement | null = actionsTriggerRef.current) => {
		if (trigger) onAction(action, agent, trigger);
	};

	const notices: ReactNode[] = [];

	if (presence === "revoked") {
		notices.push(
			<MachineNotice
				key="revoked"
				tone="error"
				icon={<ShieldOff />}
				title="Connection revoked"
				action={
					<Button asChild variant="outline" size="sm">
						<Link {...connectionLink(agent.id)}>Reconnect</Link>
					</Button>
				}
			>
				<p>This machine can’t connect until you reconnect it. Its sources are kept.</p>
			</MachineNotice>,
		);
	}

	if (presence === "pending") {
		notices.push(
			<MachineNotice
				key="pending"
				tone="info"
				icon={<Clock />}
				title="Setup not finished"
				action={
					<Button asChild variant="outline" size="sm">
						<Link {...connectionLink(agent.id)}>Finish setup</Link>
					</Button>
				}
			>
				<p>The agent on this machine hasn’t connected yet.</p>
			</MachineNotice>,
		);
	}

	if (update && hasUpdateNotice(update)) {
		notices.push(
			<MachineUpdateNotice
				key="update"
				agent={agent}
				onRequest={(tag, trigger) => onUpdate(agent, tag, trigger)}
			/>,
		);
	}

	if (presence === "degraded") {
		notices.push(
			<MachineNotice key="degraded" tone="warning" icon={<TriangleAlert />} title="Connected, but not ready">
				<p>
					Check the agent on this machine with <code>sudo zerobyte-agent logs</code>.
				</p>
			</MachineNotice>,
		);
	}

	if (!isLocal && presence === "online" && capabilities.restoreSandboxError) {
		notices.push(
			<MachineNotice key="restore" tone="warning" icon={<TriangleAlert />} title="Remote restore unavailable">
				<p>
					{capabilities.restoreSandboxError} Run <code>sudo zerobyte-agent check</code> on this machine for
					details. Backups remain available.
				</p>
			</MachineNotice>,
		);
	}

	if (isInsecure) {
		notices.push(
			<MachineNotice key="insecure" tone="warning" icon={<ShieldOff />} title="Insecure HTTP">
				<p>
					{presence === "online"
						? "Connected without TLS. Credentials and controller traffic are sent unencrypted."
						: "Last connection used HTTP without TLS. Credentials and controller traffic were sent unencrypted."}{" "}
					Use HTTPS to secure this connection.
				</p>
			</MachineNotice>,
		);
	}

	if (!isLocal && presence === "online" && capabilities.trustedRoots.length === 0) {
		notices.push(
			<MachineNotice key="no-roots" tone="warning" icon={<FolderPlus />} title="No folders shared yet">
				<p>
					Run <code>sudo zerobyte-agent folders add</code> on this machine to choose what Zerobyte can back
					up.
				</p>
			</MachineNotice>,
		);
	}

	return (
		<li className="min-w-0 space-y-2 p-2">
			<div
				className={cn(
					"grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 gap-y-3 lg:items-center",
					machineGridColumns,
				)}
			>
				<div className="flex min-h-9 min-w-0 flex-col justify-center lg:col-start-1 lg:row-start-1">
					<h3 className="truncate text-sm font-medium">{machineName}</h3>
					{subtitle && <p className="truncate text-sm text-muted-foreground">{subtitle}</p>}
				</div>

				<div className="flex justify-end lg:col-start-5 lg:row-start-1">
					{isLocal && onRepositoryAccess && (
						<Button
							variant="ghost"
							size="icon"
							aria-label={`Repository access for ${machineName}`}
							onClick={(event) => onRepositoryAccess(agent, event.currentTarget)}
						>
							<Database aria-hidden="true" />
						</Button>
					)}
					{!isLocal && (
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button
									ref={actionsTriggerRef}
									type="button"
									variant="ghost"
									size="icon"
									aria-label={`Actions for ${machineName}`}
								>
									<MoreHorizontal aria-hidden="true" />
								</Button>
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end">
								{onRepositoryAccess && (
									<DropdownMenuItem
										onSelect={() => {
											if (actionsTriggerRef.current)
												onRepositoryAccess(agent, actionsTriggerRef.current);
										}}
									>
										<Database aria-hidden="true" />
										Repository access
									</DropdownMenuItem>
								)}
								<DropdownMenuItem asChild>
									<Link {...connectionLink(agent.id)}>
										<RotateCw aria-hidden="true" />
										Get connection command
									</Link>
								</DropdownMenuItem>
								<DropdownMenuSeparator />
								{presence !== "revoked" && (
									<DropdownMenuItem variant="destructive" onSelect={() => select("revoke")}>
										<ShieldOff aria-hidden="true" />
										Revoke connection
									</DropdownMenuItem>
								)}
								<DropdownMenuItem variant="destructive" onSelect={() => select("delete")}>
									<Trash2 aria-hidden="true" />
									Delete machine
								</DropdownMenuItem>
							</DropdownMenuContent>
						</DropdownMenu>
					)}
				</div>

				<dl className="col-span-full grid min-w-0 grid-cols-2 gap-x-4 gap-y-3 lg:contents">
					<Cell label="Status" className="lg:col-start-2 lg:row-start-1">
						<MachineStatusBadge agent={agent} />
						{presence === "offline" && agent.lastSeenAt !== null && (
							<p className="mt-1 text-xs text-muted-foreground">
								Last seen <TimeAgo date={agent.lastSeenAt} />
							</p>
						)}
					</Cell>
					<Cell label="Agent" className="lg:col-start-3 lg:row-start-1">
						<p>{capabilities.agentVersion ?? <span className="text-muted-foreground">—</span>}</p>
						{capabilities.resticVersion && (
							<p className="text-muted-foreground">Restic {capabilities.resticVersion}</p>
						)}
					</Cell>
					<Cell
						label="Allowed locations"
						className={cn("col-span-2 lg:col-span-1 lg:col-start-4 lg:row-start-1", {
							"hidden lg:block": !reportsLocations,
						})}
					>
						{reportsLocations ? (
							<AllowedLocations agent={agent} />
						) : (
							<span className="text-muted-foreground">—</span>
						)}
					</Cell>
				</dl>
			</div>

			{notices}
		</li>
	);
}
