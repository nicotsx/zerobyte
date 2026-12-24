import type { ListSourceMachinesResponse } from "~/client/api-client/types.gen";
import { BUILT_IN_LOCAL_AGENT_ID } from "@zerobyte/contracts/backup-context";
import { useWatch, type UseFormReturn } from "react-hook-form";
import { Checkbox } from "~/client/components/ui/checkbox";
import { FormDescription, FormField, FormItem, FormMessage } from "~/client/components/ui/form";
import { getMachineStatus, machineStatusLabels } from "~/client/lib/machine-status";
import type { RepositoryFormValues } from "../create-repository-form";

export const RepositoryAccessField = ({
	form,
	machines,
}: {
	form: UseFormReturn<RepositoryFormValues>;
	machines: ListSourceMachinesResponse;
}) => {
	const selectedIds = useWatch({ control: form.control, name: "allowedAgentIds" });
	const options = machines.filter(
		(machine) =>
			(machine.revokedAt === null && !machine.pendingEnrollment) ||
			selectedIds?.includes(machine.id) ||
			form.formState.defaultValues?.allowedAgentIds?.includes(machine.id),
	);
	if (!options.length && selectedIds?.length !== 0) return null;

	return (
		<FormField
			control={form.control}
			name="allowedAgentIds"
			defaultValue={[BUILT_IN_LOCAL_AGENT_ID, ...options.map((machine) => machine.id)]}
			render={({ field }) => {
				const selected = field.value ?? [];
				const choices = [
					{ id: BUILT_IN_LOCAL_AGENT_ID, name: "This server", status: null },
					...options.map(
						(machine) =>
							({ id: machine.id, name: machine.name, status: getMachineStatus(machine) }) as const,
					),
				];

				return (
					<FormItem>
						<fieldset className="space-y-2">
							<legend className="text-sm font-medium">Repository access</legend>
							<FormDescription>
								Only selected machines can back up and restore here. Zerobyte uses an available machine
								to browse snapshots and run maintenance.
							</FormDescription>
							<div className="divide-y rounded-md border">
								{choices.map(({ id, name, status }) => (
									<label key={id} className="flex items-center gap-3 px-3 py-2 text-sm">
										<Checkbox
											checked={selected.includes(id)}
											disabled={status === "revoked" && !selected.includes(id)}
											onCheckedChange={(checked) =>
												field.onChange(
													checked
														? [...selected, id]
														: selected.filter((item) => item !== id),
												)
											}
										/>
										<span className="min-w-0 break-words">{name}</span>
										{status && (
											<span className="ml-auto text-xs text-muted-foreground">
												{machineStatusLabels[status]}
											</span>
										)}
									</label>
								))}
							</div>
							<FormDescription>
								Select only machines you trust. They can receive the repository password and storage
								credentials.
							</FormDescription>
							<FormMessage />
						</fieldset>
					</FormItem>
				);
			}}
		/>
	);
};
