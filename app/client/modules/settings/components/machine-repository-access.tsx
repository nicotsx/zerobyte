import { useMutation, useQuery } from "@tanstack/react-query";
import { isSharedRepositoryBackend } from "@zerobyte/contracts/backup-context";
import { useState, type RefObject } from "react";
import { toast } from "sonner";
import {
	changeAgentRepositoriesMutation,
	listRepositoriesOptions,
} from "~/client/api-client/@tanstack/react-query.gen";
import type { ListAgentsResponse, ListRepositoriesResponse } from "~/client/api-client/types.gen";
import { Checkbox } from "~/client/components/ui/checkbox";
import { getMachineDisplayName } from "~/lib/machine-name";
import { ConfirmActionDialog } from "./confirm-action-dialog";

type Machine = ListAgentsResponse[number];
type Repository = Pick<ListRepositoriesResponse[number], "id" | "name" | "type" | "allowedAgentIds">;

const editableRepositories = (repositories: ListRepositoriesResponse) =>
	repositories.filter((repo) => !repo.provisioningId && isSharedRepositoryBackend(repo.type));

export const useEditableRepositories = () =>
	useQuery({
		...listRepositoriesOptions(),
		select: editableRepositories,
	});

export function RepositoryChoices({
	repositories,
	selected,
	onChange,
	machine,
	disabled,
}: {
	repositories: Repository[];
	selected: string[];
	onChange: (ids: string[]) => void;
	machine?: Machine;
	disabled: boolean;
}) {
	if (!repositories.length) return null;
	return (
		<fieldset className="space-y-2" disabled={disabled}>
			<legend className="text-sm font-medium">Repository access</legend>
			<p className="text-xs text-muted-foreground">
				This machine can back up, restore, browse snapshots and run maintenance on selected repositories. It can
				receive their passwords and storage credentials.
			</p>
			<div className="max-h-56 divide-y overflow-y-auto rounded-md border">
				{repositories.map((repo) => {
					const checked = selected.includes(repo.id);
					const hasAccess = machine && repo.allowedAgentIds.includes(machine.id);
					const lastMachine = hasAccess && repo.allowedAgentIds.length === 1;
					const cannotGrant = machine?.revokedAt != null && !hasAccess;
					return (
						<label key={repo.id} className="flex items-center gap-3 px-3 py-2 text-sm">
							<Checkbox
								checked={checked}
								disabled={disabled || lastMachine || cannotGrant}
								onCheckedChange={(next) =>
									onChange(next ? [...selected, repo.id] : selected.filter((id) => id !== repo.id))
								}
							/>
							<span className="min-w-0 break-words">{repo.name}</span>
							<span className="ml-auto shrink-0 text-xs text-muted-foreground">
								{lastMachine ? "Only machine" : repo.type.toUpperCase()}
							</span>
						</label>
					);
				})}
			</div>
		</fieldset>
	);
}

export function MachineRepositoryDialog({
	machine,
	repositories,
	returnFocusRef,
	getFallbackFocus,
	onClose,
}: {
	machine: Machine;
	repositories: Repository[];
	returnFocusRef: RefObject<HTMLElement | null>;
	getFallbackFocus: () => HTMLElement | null;
	onClose: () => void;
}) {
	const initial = repositories.filter((repo) => repo.allowedAgentIds.includes(machine.id)).map((repo) => repo.id);
	const [selected, setSelected] = useState(initial);
	const grant = selected.filter((id) => !initial.includes(id));
	const revoke = initial.filter((id) => !selected.includes(id));
	const mutation = useMutation({
		...changeAgentRepositoriesMutation(),
		onSuccess: () => {
			toast.success("Repository access updated");
			onClose();
		},
	});
	return (
		<ConfirmActionDialog
			open
			title={getMachineDisplayName(machine.name)}
			description="Removing access stops future jobs on this machine. It cannot revoke credentials already shared."
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			returnFocusRef={returnFocusRef}
			getFallbackFocus={getFallbackFocus}
			lockDismissal={mutation.isPending}
			confirmLabel="Save access"
			variant="primary"
			pending={mutation.isPending}
			disabled={!grant.length && !revoke.length}
			error={mutation.isError ? mutation.error?.message || "Could not update repository access." : null}
			onConfirm={() => mutation.mutate({ path: { agentId: machine.id }, body: { grant, revoke } })}
		>
			<RepositoryChoices
				repositories={repositories}
				selected={selected}
				onChange={setSelected}
				machine={machine}
				disabled={mutation.isPending}
			/>
		</ConfirmActionDialog>
	);
}
