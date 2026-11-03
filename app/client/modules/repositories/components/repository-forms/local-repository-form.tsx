import type { UseFormReturn } from "react-hook-form";
import { useWatch } from "react-hook-form";
import { AlertTriangle } from "lucide-react";
import { BUILT_IN_LOCAL_AGENT_ID } from "@zerobyte/contracts/backup-context";
import { usePermissions } from "~/client/hooks/use-permissions";
import { useQuery } from "@tanstack/react-query";
import {
	FormItem,
	FormLabel,
	FormDescription,
	FormField,
	FormControl,
	FormMessage,
} from "../../../../components/ui/form";
import { Input } from "../../../../components/ui/input";
import type { RepositoryFormValues } from "../create-repository-form";
import { listSourceMachinesOptions } from "~/client/api-client/@tanstack/react-query.gen";
import { FolderSelector } from "~/client/components/folder-selector";
import { isMachineAvailable } from "~/client/lib/machine-status";
import { MachineSelect } from "~/client/modules/volumes/components/machine-select";
import { MachineDirectoryBrowser } from "~/client/modules/volumes/components/machine-directory-browser";

type Props = {
	form: UseFormReturn<RepositoryFormValues>;
	exactPath: boolean;
	mode: "create" | "update";
	agentName?: string | null;
	repositoryBase: string;
};

export const LocalRepositoryForm = ({ form, exactPath, mode, repositoryBase, agentName }: Props) => {
	const [agentId, trustedRootId] = useWatch({ control: form.control, name: ["agentId", "trustedRootId"] });

	const permissions = usePermissions();
	const includeServer = permissions.hasRuntimeFeature("localFilesystem");
	const selectedMachine = agentId ?? (includeServer ? BUILT_IN_LOCAL_AGENT_ID : "");
	const onAnotherMachine = selectedMachine !== BUILT_IN_LOCAL_AGENT_ID;
	const selectMachine = mode === "create" && permissions.hasRuntimeFeature("remoteAgents");
	const machinesQuery = useQuery({ ...listSourceMachinesOptions(), enabled: selectMachine || onAnotherMachine });
	const machines = machinesQuery.data ?? [];
	const machine = machines.find((candidate) => candidate.id === agentId);

	const repositoryRoots = machine?.trustedRoots.filter((candidate) => candidate.canStoreRepository === true) ?? [];

	return (
		<>
			{selectMachine && (
				<FormField
					control={form.control}
					name="agentId"
					render={({ field }) => (
						<FormItem>
							<FormLabel>Machine</FormLabel>
							<MachineSelect
								machines={machines}
								includeServer={includeServer}
								value={selectedMachine}
								onValueChange={(value) => {
									field.onChange(value);
									form.setValue("trustedRootId", undefined);
									form.setValue("path", value === BUILT_IN_LOCAL_AGENT_ID ? repositoryBase : "");
									form.setValue("customPassword", undefined);
									form.clearErrors("path");
								}}
							/>
							<FormDescription>
								Local repositories only accept backups from sources on the selected machine.
							</FormDescription>
							<FormMessage />
						</FormItem>
					)}
				/>
			)}

			{mode === "update" && (
				<FormItem>
					<FormLabel>Machine</FormLabel>
					<Input
						value={onAnotherMachine ? (agentName ?? "Unavailable machine") : "This server"}
						disabled
						readOnly
					/>
					<FormDescription>The machine that stores this repository cannot be changed.</FormDescription>
				</FormItem>
			)}

			{onAnotherMachine && agentId && !machine && (
				<p className="text-sm text-muted-foreground">
					{machinesQuery.isLoading ? "Loading machine…" : "Machine unavailable."}
				</p>
			)}
			{machine && repositoryRoots.length === 0 && (
				<p className="text-sm text-muted-foreground">
					No location on {machine.name} allows repositories. Run{" "}
					<code>zerobyte-agent folders allow-repository</code> or enable <code>allowRepository</code> in{" "}
					<code>ZEROBYTE_AGENT_ROOTS</code> and restart the agent.
				</p>
			)}

			{(!onAnotherMachine || repositoryRoots.length > 0) && (
				<FormField
					control={form.control}
					name="path"
					render={({ field }) => (
						<FormItem>
							<FormLabel>Directory path</FormLabel>
							{machine ? (
								<MachineDirectoryBrowser
									key={machine.id}
									agentId={machine.id}
									roots={repositoryRoots}
									value={
										trustedRootId && field.value
											? {
													rootId: trustedRootId,
													relativePath: field.value === "." ? "" : field.value,
												}
											: null
									}
									disabled={!isMachineAvailable(machine)}
									suffix={
										!exactPath && <span className="text-muted-foreground">/{"{unique-id}"}</span>
									}
									onChange={({ rootId, relativePath }) => {
										form.setValue("trustedRootId", rootId);
										field.onChange(relativePath || ".");
									}}
								/>
							) : (
								<FormControl>
									<FolderSelector
										value={field.value || repositoryBase}
										onChange={field.onChange}
										displayValue={
											<>
												{field.value || repositoryBase}
												{!exactPath && (
													<span className="text-muted-foreground">/{"{unique-id}"}</span>
												)}
											</>
										}
										webBrowser={{
											mode: "dialog",
											title: "Select Repository Directory",
											description:
												"Choose a directory from the filesystem to store the repository.",
											warning: {
												title: (
													<>
														<AlertTriangle className="h-5 w-5 text-yellow-500" />
														Important: Host mount required
													</>
												),
												description: (
													<>
														<div>
															When selecting a custom path, ensure it is mounted from the
															host machine into the container.
														</div>
														<div className="font-medium">
															If the path is not a host mount, you will lose your
															repository data when the container restarts.
														</div>
														<div className="text-sm text-muted-foreground">
															The default path{" "}
															<code className="bg-muted px-1 rounded">
																{repositoryBase}
															</code>{" "}
															is safe to use if you followed the recommended Docker
															Compose setup.
														</div>
													</>
												),
												continueLabel: "I Understand, Continue",
											},
										}}
									/>
								</FormControl>
							)}
							<FormDescription>
								{exactPath
									? "The exact path to your existing repository."
									: "A unique subdirectory will be created inside this directory to store the repository."}
							</FormDescription>
							<FormMessage />
						</FormItem>
					)}
				/>
			)}
		</>
	);
};
