import { isSharedRepositoryBackend } from "@zerobyte/contracts/backup-context";
import { useMutation, useSuspenseQuery } from "@tanstack/react-query";
import type { UpdateRepositoryData } from "~/client/api-client/types.gen";
import { Database } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { getRepositoryOptions, updateRepositoryMutation } from "~/client/api-client/@tanstack/react-query.gen";
import {
	CreateRepositoryForm,
	formSchema,
	type RepositoryFormValues,
} from "~/client/modules/repositories/components/create-repository-form";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "~/client/components/ui/alert-dialog";
import { Button } from "~/client/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "~/client/components/ui/card";
import { parseError } from "~/client/lib/errors";
import { Alert, AlertDescription } from "~/client/components/ui/alert";
import type { RepositoryConfig } from "@zerobyte/core/restic";
import { useNavigate } from "@tanstack/react-router";
import { ManagedBadge } from "~/client/components/managed-badge";

const riskyLocationFieldsByBackend = {
	local: ["path", "trustedRootId"],
	s3: ["endpoint", "bucket"],
	r2: ["endpoint", "bucket"],
	gcs: ["bucket", "projectId"],
	azure: ["container", "accountName", "endpointSuffix"],
	rest: ["url", "path"],
	sftp: ["host", "port", "path", "user"],
	rclone: ["remote", "path"],
} as const;

const hasRiskyLocationChange = (initialConfig: RepositoryConfig, nextConfig: RepositoryConfig): boolean => {
	const fields = riskyLocationFieldsByBackend[initialConfig.backend] ?? [];

	return fields.some(
		(field) => initialConfig[field as keyof RepositoryConfig] !== nextConfig[field as keyof RepositoryConfig],
	);
};

export function EditRepositoryPage({ repositoryId }: { repositoryId: string }) {
	const navigate = useNavigate();
	const [pending, setPending] = useState<{
		body: NonNullable<UpdateRepositoryData["body"]>;
		locationChanged: boolean;
	} | null>(null);

	const { data: repository } = useSuspenseQuery({
		...getRepositoryOptions({ path: { shortId: repositoryId } }),
	});

	const updateRepository = useMutation({
		...updateRepositoryMutation(),
		onSuccess: async (data) => {
			toast.success("Repository updated successfully");
			setPending(null);
			void navigate({ to: `/repositories/${data.shortId}` });
		},
		onError: (error) => {
			toast.error("Failed to update repository", {
				description: parseError(error)?.message,
			});
		},
	});

	const [initial] = useState(repository);
	const initialAccess = initial.allowedAgentIds;
	const initialConfig = initial.config as RepositoryConfig;
	const initialCompressionMode = initial.compressionMode ?? "auto";
	const initialAutoCheckEnabled = initial.autoCheckEnabled;
	const initialValues: RepositoryFormValues = {
		...initialConfig,
		name: initial.name,
		compressionMode: initialCompressionMode,
		autoCheckEnabled: initialAutoCheckEnabled,
		agentId: initial.agentId,
		allowedAgentIds: initialAccess,
	};

	const handleSubmit = (values: RepositoryFormValues) => {
		const {
			name,
			compressionMode,
			autoCheckEnabled,
			agentId: _agentId,
			allowedAgentIds,
			...config
		} = formSchema.parse(values);

		const accessChanged =
			allowedAgentIds &&
			(allowedAgentIds.length !== initialAccess.length ||
				allowedAgentIds.some((id) => !initialAccess.includes(id)));
		const locationChanged = hasRiskyLocationChange(initialConfig, config);
		const body = {
			expectedUpdatedAt: initial.updatedAt,
			name,
			compressionMode,
			autoCheckEnabled,
			config,
			...(isSharedRepositoryBackend(config.backend) && { expectedAgentIds: initialAccess }),
			...(accessChanged && { allowedAgentIds }),
		};
		if (accessChanged || locationChanged) {
			setPending({ body, locationChanged });
			return;
		}
		updateRepository.mutate({ path: { shortId: repositoryId }, body });
	};

	return (
		<>
			<div className="container mx-auto space-y-6">
				<Card>
					<CardHeader>
						<div className="flex items-center gap-3">
							<div className="flex items-center justify-center w-10 h-10 rounded-lg bg-primary/10">
								<Database className="w-5 h-5 text-primary" />
							</div>
							<div className="flex items-center gap-2">
								<CardTitle>Edit Repository</CardTitle>
								{repository.provisioningId && <ManagedBadge />}
							</div>
						</div>
					</CardHeader>
					<CardContent className="space-y-6">
						{updateRepository.isError && (
							<Alert variant="destructive">
								<AlertDescription>
									<strong>Failed to update repository:</strong>
									<br />
									{parseError(updateRepository.error)?.message}
								</AlertDescription>
							</Alert>
						)}

						<CreateRepositoryForm
							mode="update"
							agentName={repository.agentName}
							provisioned={!!repository.provisioningId}
							initialValues={initialValues}
							onSubmit={handleSubmit}
							loading={updateRepository.isPending}
						/>
						<div className="flex justify-end pt-2">
							<Button
								type="button"
								variant="secondary"
								onClick={() => navigate({ to: `/repositories/${repository.shortId}` })}
							>
								Cancel
							</Button>
						</div>
					</CardContent>
				</Card>
			</div>

			<AlertDialog
				open={pending !== null}
				onOpenChange={(open) => {
					if (!open) setPending(null);
				}}
			>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>
							{pending?.body.allowedAgentIds
								? "Change repository access?"
								: "Repository location changed"}
						</AlertDialogTitle>
						<AlertDialogDescription>
							{pending?.body.allowedAgentIds &&
								"Newly authorized machines can receive the repository password and storage credentials. Removing access stops future jobs on that machine but cannot revoke credentials already shared."}
							{pending?.locationChanged &&
								" Confirm that the existing repository is accessible at the new location."}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction
							onClick={() => {
								if (pending)
									updateRepository.mutate({ path: { shortId: repositoryId }, body: pending.body });
							}}
							disabled={updateRepository.isPending}
						>
							Save anyway
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</>
	);
}
