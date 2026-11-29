import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { MonitorCog, Plus, RefreshCw } from "lucide-react";
import { useRef, useState } from "react";
import {
	deleteRemoteAgentMutation,
	listAgentsOptions,
	revokeRemoteAgentTokenMutation,
} from "~/client/api-client/@tanstack/react-query.gen";
import { Alert, AlertAction, AlertContent, AlertDescription, AlertTitle } from "~/client/components/ui/alert";
import { Button } from "~/client/components/ui/button";
import { Card, CardContent, CardDescription, CardTitle } from "~/client/components/ui/card";
import { cn } from "~/client/lib/utils";
import { getMachineDisplayName } from "~/lib/machine-name";
import { ConfirmActionDialog, type ConfirmActionDialogProps } from "./confirm-action-dialog";
import { MachineRow, machineGridColumns, type MachineAction } from "./machine-row";
import { useMachineUpdateConfirmation } from "./use-machine-update-confirmation";

/** Kept after closing so the dialog can animate out with its content intact. */
type Confirmation = { action: Exclude<MachineAction, "rotate">; agentId: string; machineName: string; open: boolean };

type ActionDialog = Omit<ConfirmActionDialogProps, "open" | "onOpenChange" | "returnFocusRef"> & { reset: () => void };

export function MachinesSection({ organizationId }: { organizationId: string }) {
	return <OrganizationMachines key={organizationId} organizationId={organizationId} />;
}

function OrganizationMachines({ organizationId }: { organizationId: string }) {
	const navigate = useNavigate();
	const [confirmation, setConfirmation] = useState<Confirmation | null>(null);

	const agentsQuery = useQuery({
		...listAgentsOptions({ query: { expectedOrganizationId: organizationId } }),
		refetchInterval: 5_000,
		refetchIntervalInBackground: false,
	});
	const agents = agentsQuery.data ?? [];

	const hasRemoteMachines = agents.some((agent) => agent.kind === "remote");

	const connectButtonRef = useRef<HTMLButtonElement>(null);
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

	const actionDialogs: Record<Exclude<MachineAction, "rotate">, ActionDialog> = {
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

	const confirm = (action: Exclude<MachineAction, "rotate">, agentId: string, name: string) => {
		actionDialogs[action].reset();
		setConfirmation({ action, agentId, machineName: name, open: true });
	};

	return (
		<>
			<Card id="machines" className="scroll-mt-24 gap-0 p-0">
				<div className="flex flex-col gap-4 border-b border-border/50 bg-card-header p-6 sm:flex-row sm:items-center sm:justify-between">
					<div className="min-w-0">
						<CardTitle className="flex items-center gap-2 text-balance">
							<MonitorCog className="size-5" aria-hidden="true" />
							Machines
						</CardTitle>
						<CardDescription className="mt-1.5 text-pretty">
							Machines that run backups for this organization
						</CardDescription>
					</div>
					<Button
						ref={connectButtonRef}
						type="button"
						variant="primary"
						className="w-full shrink-0 sm:w-auto"
						onClick={() =>
							void navigate({ to: "/settings/machines/connect", search: { scope: "organization" } })
						}
					>
						<Plus className="mr-2 size-4" aria-hidden="true" />
						Connect machine
					</Button>
				</div>

				<CardContent className="min-w-0 space-y-4 p-6">
					{agentsQuery.isError && (
						<Alert variant="destructive">
							<AlertContent>
								<AlertTitle>Could not refresh machines</AlertTitle>
								{agentsQuery.data && (
									<AlertDescription>Showing the last known details.</AlertDescription>
								)}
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
									onAction={(action, target, trigger) => {
										if (action === "rotate") {
											void navigate({
												to: "/settings/machines/connect",
												search: { agentId: target.id, scope: "organization" },
											});
											return;
										}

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
				</CardContent>
			</Card>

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
		</>
	);
}
