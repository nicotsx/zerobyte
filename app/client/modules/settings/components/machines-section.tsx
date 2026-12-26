import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Plus, RefreshCw } from "lucide-react";
import { useRef, useState } from "react";
import {
	deleteRemoteAgentMutation,
	listAgentsOptions,
	revokeRemoteAgentTokenMutation,
} from "~/client/api-client/@tanstack/react-query.gen";
import { Alert, AlertAction, AlertContent, AlertDescription, AlertTitle } from "~/client/components/ui/alert";
import { Button } from "~/client/components/ui/button";
import { cn } from "~/client/lib/utils";
import { getMachineDisplayName } from "~/lib/machine-name";
import { ConfirmActionDialog, type ConfirmActionDialogProps } from "./confirm-action-dialog";
import type { ListAgentsResponse, ListRepositoriesResponse } from "~/client/api-client/types.gen";
import { MachineRepositoryDialog, useEditableRepositories } from "./machine-repository-access";
import { MachineRow, machineGridColumns, type MachineAction } from "./machine-row";
import { connectionLink } from "./machine-links";
import { SettingsPage, SettingsSection } from "./settings-layout";
import { useMachineUpdateConfirmation } from "./use-machine-update-confirmation";

/** Kept after closing so the dialog can animate out with its content intact. */
type Confirmation = { action: MachineAction; agentId: string; machineName: string; open: boolean };

type ActionDialog = Omit<ConfirmActionDialogProps, "open" | "onOpenChange" | "returnFocusRef"> & { reset: () => void };

export function MachinesSection({ organizationId }: { organizationId: string }) {
	return <OrganizationMachines key={organizationId} organizationId={organizationId} />;
}

function OrganizationMachines({ organizationId }: { organizationId: string }) {
	const [confirmation, setConfirmation] = useState<Confirmation | null>(null);

	const agentsQuery = useQuery({
		...listAgentsOptions({ query: { expectedOrganizationId: organizationId } }),
		refetchInterval: 5_000,
		refetchIntervalInBackground: false,
	});
	const agents = agentsQuery.data ?? [];

	const hasRemoteMachines = agents.some((agent) => agent.kind === "remote");
	const repositoriesQuery = useEditableRepositories();
	const repositories = repositoriesQuery.data;
	const [access, setAccess] = useState<{
		machine: ListAgentsResponse[number];
		repositories: ListRepositoriesResponse;
	} | null>(null);

	const openAccess = (machine: ListAgentsResponse[number], trigger: HTMLButtonElement) => {
		if (!repositories) return;
		returnFocusRef.current = trigger;
		setAccess({ machine, repositories });
	};

	const connectButtonRef = useRef<HTMLAnchorElement>(null);
	const returnFocusRef = useRef<HTMLElement | null>(null);

	const update = useMachineUpdateConfirmation(connectButtonRef);

	const closeConfirmation = () => setConfirmation((current) => current && { ...current, open: false });

	const revokeCredential = useMutation({ ...revokeRemoteAgentTokenMutation(), onSuccess: closeConfirmation });

	const deleteMachine = useMutation({
		...deleteRemoteAgentMutation(),
		onSuccess: () => {
			returnFocusRef.current = connectButtonRef.current;
			closeConfirmation();
		},
	});

	const machineName = confirmation?.machineName ?? "";
	const path = { agentId: confirmation?.agentId ?? "" };

	const actionDialogs: Record<MachineAction, ActionDialog> = {
		revoke: {
			title: `Revoke ${machineName}`,
			description:
				"This machine will disconnect and its credential will stop working immediately. Existing Sources are retained, and you can get a fresh connection command later.",
			confirmLabel: "Revoke",
			variant: "destructive",
			pending: revokeCredential.isPending,
			error: revokeCredential.isError
				? revokeCredential.error?.message || "Could not revoke the connection. Try again."
				: null,
			onConfirm: () => revokeCredential.mutate({ path }),
			reset: revokeCredential.reset,
		},
		delete: {
			title: `Delete ${machineName}?`,
			description: "This machine will disconnect and be removed. Delete its sources first.",
			confirmLabel: "Delete machine",
			variant: "destructive",
			pending: deleteMachine.isPending,
			error: deleteMachine.isError
				? deleteMachine.error?.message || "Could not delete the machine. Try again."
				: null,
			onConfirm: () => deleteMachine.mutate({ path }),
			reset: deleteMachine.reset,
		},
	};

	const confirm = (action: MachineAction, agentId: string, name: string) => {
		actionDialogs[action].reset();
		setConfirmation({ action, agentId, machineName: name, open: true });
	};

	return (
		<SettingsPage>
			<SettingsSection
				title="Machines"
				description="Machines that run backups for this organization."
				action={
					<Button asChild variant="primary" className="w-full sm:w-auto">
						<Link ref={connectButtonRef} {...connectionLink()}>
							<Plus className="mr-2 size-4" aria-hidden="true" />
							Connect machine
						</Link>
					</Button>
				}
				contentClassName="space-y-4"
			>
				{agentsQuery.isError && (
					<Alert variant="destructive">
						<AlertContent>
							<AlertTitle>Could not refresh machines</AlertTitle>
							{agentsQuery.data && <AlertDescription>Showing the last known details.</AlertDescription>}
						</AlertContent>
						<AlertAction>
							<Button
								type="button"
								variant="outline"
								size="sm"
								onClick={() => void agentsQuery.refetch()}
								loading={agentsQuery.isFetching}
							>
								<RefreshCw className="mr-2 size-4" aria-hidden="true" />
								Retry
							</Button>
						</AlertAction>
					</Alert>
				)}

				{hasRemoteMachines && repositoriesQuery.isError && (
					<Alert variant="destructive">
						<AlertContent>
							<AlertTitle>Could not load repository access</AlertTitle>
						</AlertContent>
						<AlertAction>
							<Button
								type="button"
								variant="outline"
								size="sm"
								loading={repositoriesQuery.isFetching}
								onClick={() => void repositoriesQuery.refetch()}
							>
								Retry
							</Button>
						</AlertAction>
					</Alert>
				)}

				<div className="min-w-0 rounded-md border">
					<div
						className={cn(
							"hidden h-10 items-center gap-x-4 border-b px-2 text-sm font-medium lg:grid",
							machineGridColumns,
						)}
						aria-hidden="true"
					>
						<span>Machine</span>
						<span>Status</span>
						<span>Agent</span>
						<span>Allowed locations</span>
						<span className="text-right">Actions</span>
					</div>

					<ul className="min-w-0 divide-y" aria-label="Machines">
						{agents.map((agent) => (
							<MachineRow
								key={agent.id}
								agent={agent}
								onUpdate={update.open}
								onRepositoryAccess={hasRemoteMachines && repositories?.length ? openAccess : undefined}
								onAction={(action, target, trigger) => {
									returnFocusRef.current = trigger;
									confirm(action, target.id, getMachineDisplayName(target.name));
								}}
							/>
						))}
					</ul>

					{agentsQuery.isPending && (
						<output className="block p-4 text-center text-sm text-muted-foreground">
							Loading machines…
						</output>
					)}
					{agentsQuery.data && !hasRemoteMachines && (
						<p
							className={cn("p-4 text-center text-sm text-pretty text-muted-foreground", {
								"border-t": agents.length > 0,
							})}
						>
							No remote machines yet. Connect one to back up files from another server.
						</p>
					)}
				</div>
			</SettingsSection>

			{access && (
				<MachineRepositoryDialog
					{...access}
					returnFocusRef={returnFocusRef}
					getFallbackFocus={() => connectButtonRef.current}
					onClose={() => setAccess(null)}
				/>
			)}
			{update.dialog && <ConfirmActionDialog {...update.dialog} />}

			{confirmation && (
				<ConfirmActionDialog
					{...actionDialogs[confirmation.action]}
					open={confirmation.open}
					onOpenChange={(open) => !open && closeConfirmation()}
					returnFocusRef={returnFocusRef}
					getFallbackFocus={() => connectButtonRef.current}
				/>
			)}
		</SettingsPage>
	);
}
