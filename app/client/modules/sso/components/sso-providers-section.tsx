import { useMutation, useSuspenseQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Trash2 } from "lucide-react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { deleteSsoProviderMutation, getSsoSettingsOptions } from "~/client/api-client/@tanstack/react-query.gen";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	AlertDialogTrigger,
} from "~/client/components/ui/alert-dialog";
import { Button } from "~/client/components/ui/button";
import { Input } from "~/client/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "~/client/components/ui/table";
import { getOrigin } from "~/client/functions/get-origin";
import { cn } from "~/client/lib/utils";
import { SettingsSection } from "~/client/modules/settings/components/settings-layout";
import { EditSsoProviderDialog } from "./edit-sso-provider-dialog";

export function SsoProvidersSection({ action }: { action?: ReactNode }) {
	const originQuery = useServerFn(getOrigin);
	const { data } = useSuspenseQuery({ queryKey: ["app-origin"], queryFn: originQuery });

	const ssoSettingsQuery = useSuspenseQuery(getSsoSettingsOptions());
	const providers = ssoSettingsQuery.data.providers;

	const deleteProviderMutation = useMutation({
		...deleteSsoProviderMutation(),
		onSuccess: () => {
			toast.success("SSO provider deleted");
		},
		onError: (error) => {
			toast.error("Failed to delete provider", { description: error.message });
		},
	});

	return (
		<SettingsSection
			title="Identity providers"
			description="OIDC providers that members of this organization can sign in with. People must be invited or already have an account before they can use one."
			action={action}
		>
			<div className="rounded-md border">
				<Table>
					<TableHeader>
						<TableRow>
							<TableHead>Provider ID</TableHead>
							<TableHead>Domain</TableHead>
							<TableHead>Issuer</TableHead>
							<TableHead>Type</TableHead>
							<TableHead>Callback URL</TableHead>
							<TableHead className="text-right">Actions</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{providers.map((provider) => (
							<TableRow key={provider.providerId}>
								<TableCell className="font-medium">
									<div className="flex items-center gap-2">{provider.providerId}</div>
								</TableCell>
								<TableCell>{provider.domain}</TableCell>
								<TableCell className="break-all">{provider.issuer}</TableCell>
								<TableCell>
									<div className="flex items-center gap-2">
										<span className="uppercase text-xs font-medium px-2 py-0.5 rounded border">
											{provider.type}
										</span>
									</div>
								</TableCell>
								<TableCell>
									<Input
										type="text"
										readOnly
										value={`${data}/api/auth/sso/callback/${provider.providerId}`}
										className="h-8 max-w-62.5 font-mono text-xs text-muted-foreground"
										onClick={(e) => e.currentTarget.select()}
									/>
								</TableCell>
								<TableCell className="text-right">
									{provider.type === "oidc" && (
										<EditSsoProviderDialog providerId={provider.providerId} />
									)}
									<AlertDialog>
										<AlertDialogTrigger asChild>
											<Button
												type="button"
												variant="ghost"
												size="icon"
												title="Delete provider"
												loading={deleteProviderMutation.isPending}
												disabled={deleteProviderMutation.isPending}
											>
												<Trash2 className="h-4 w-4 text-destructive" />
											</Button>
										</AlertDialogTrigger>
										<AlertDialogContent>
											<AlertDialogHeader>
												<AlertDialogTitle>Delete SSO provider</AlertDialogTitle>
												<AlertDialogDescription>
													Are you sure you want to delete the SSO provider{" "}
													<strong>{provider.providerId}</strong>? This action cannot be
													undone.
												</AlertDialogDescription>
											</AlertDialogHeader>
											<AlertDialogFooter>
												<AlertDialogCancel>Cancel</AlertDialogCancel>
												<AlertDialogAction
													className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
													onClick={() =>
														deleteProviderMutation.mutate({
															path: { providerId: provider.providerId },
														})
													}
												>
													Delete
												</AlertDialogAction>
											</AlertDialogFooter>
										</AlertDialogContent>
									</AlertDialog>
								</TableCell>
							</TableRow>
						))}
						<TableRow className={cn({ hidden: providers.length > 0 })}>
							<TableCell colSpan={7} className="text-center text-sm text-muted-foreground">
								No providers registered yet.
							</TableCell>
						</TableRow>
					</TableBody>
				</Table>
			</div>
		</SettingsSection>
	);
}
