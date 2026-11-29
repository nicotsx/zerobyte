import { Loader2, Plus, ShieldOff } from "lucide-react";
import type { ReactNode } from "react";
import type { ListAgentsResponse } from "~/client/api-client/types.gen";
import { Button } from "~/client/components/ui/button";
import { getMachineDisplayName } from "~/lib/machine-name";
import { MachineNotice } from "./machine-notice";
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

export function MachineConnectionSuccess({
	agent,
	onDone,
	onCreateSource,
}: {
	agent: Agent;
	onDone: () => void;
	onCreateSource: () => void;
}) {
	const machineName = getMachineDisplayName(agent.name);
	const capabilities = agent.capabilities;
	const hasFolders = capabilities.trustedRoots.length > 0;
	const canCreateSource = capabilities.trustedRoots.some((root) => root.canBackup);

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
					<p className="text-sm text-pretty text-muted-foreground">
						{hasFolders
							? `Zerobyte can browse and back up these folders on ${machineName}.`
							: `${machineName} isn’t sharing any folders yet. Run this command on it to choose what Zerobyte can back up.`}
					</p>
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
				<Button variant="secondary" onClick={onDone}>
					Done
				</Button>
				{canCreateSource && (
					<Button variant="primary" onClick={onCreateSource}>
						<Plus className="mr-2 size-4" aria-hidden="true" />
						Create a Source
					</Button>
				)}
			</div>
		</>
	);
}
