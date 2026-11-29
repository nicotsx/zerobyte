import { Loader2, Plus, ShieldOff } from "lucide-react";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import type { ListAgentsResponse } from "~/client/api-client/types.gen";
import { Button } from "~/client/components/ui/button";
import { getMachineDisplayName } from "~/lib/machine-name";
import { MachineNotice } from "./machine-notice";
import { machinesLink } from "./machine-links";
import { AllowedLocations } from "./machine-row";
import { CopyField } from "./machine-setup-forms";
import { MachineStatusBadge } from "./machine-status-indicator";

type Agent = ListAgentsResponse[number];

function Detail({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="min-w-0 space-y-1">
			<dt className="text-xs text-muted-foreground">{label}</dt>
			<dd className="truncate text-sm">{children ?? "—"}</dd>
		</div>
	);
}

export function MachineConnectionSuccess({ agent }: { agent: Agent }) {
	const machineName = getMachineDisplayName(agent.name);
	const capabilities = agent.capabilities;
	const hasFolders = capabilities.trustedRoots.length > 0;
	const canCreateSource = capabilities.trustedRoots.some((root) => root.canBackup);
	const hasBlockedFolders = capabilities.trustedRoots.some((root) => !root.canBackup);

	let foldersDescription = `${machineName} isn’t sharing any folders yet. Run this command on it to choose what Zerobyte can back up.`;
	if (hasFolders) foldersDescription = `Zerobyte can browse and back up these folders on ${machineName}.`;
	if (hasBlockedFolders) {
		foldersDescription = `${machineName} shares these folders with Zerobyte. Locked folders can be browsed but not backed up.`;
	}

	return (
		<>
			{capabilities.connectionSecurity === "insecure" && (
				<MachineNotice tone="warning" icon={<ShieldOff />} title="Insecure HTTP">
					<p>
						Connected without TLS. Credentials and controller traffic are sent unencrypted. Use HTTPS to
						secure this connection.
					</p>
				</MachineNotice>
			)}

			<dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
				<Detail label="Status">
					<MachineStatusBadge agent={agent} />
				</Detail>
				<Detail label="Hostname">{capabilities.hostname}</Detail>
				<Detail label="Agent">{capabilities.agentVersion}</Detail>
				<Detail label="Restic">{capabilities.resticVersion}</Detail>
			</dl>

			<section className="space-y-3 border-t pt-6" aria-labelledby="allowed-locations-heading">
				<div className="space-y-1">
					<h2 id="allowed-locations-heading" className="text-sm font-medium">
						Allowed locations
					</h2>
					<p className="text-sm text-pretty text-muted-foreground">{foldersDescription}</p>
				</div>

				{hasFolders ? (
					<AllowedLocations agent={agent} />
				) : (
					<>
						<CopyField label="Folder command" filename="Terminal" value="sudo zerobyte-agent folders add" />
						<p className="flex items-center gap-2 text-xs text-muted-foreground">
							<Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
							Waiting for folders…
						</p>
					</>
				)}
			</section>

			<div className="flex justify-end gap-2 border-t pt-4">
				<Button asChild variant="secondary">
					<Link {...machinesLink}>Done</Link>
				</Button>
				{canCreateSource && (
					<Button asChild variant="primary">
						<Link to="/volumes/create">
							<Plus className="mr-2 size-4" aria-hidden="true" />
							Create a Source
						</Link>
					</Button>
				)}
			</div>
		</>
	);
}
