import { useMutation, useQuery } from "@tanstack/react-query";
import { Link2 } from "lucide-react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useRef, useState, type RefObject } from "react";
import { toast } from "sonner";
import {
	confirmSsoAccountLinkMutation,
	getSsoAccountLinkConfirmationOptions,
	getSsoAccountLinkProvidersOptions,
	startSsoAccountLinkMutation,
	unlinkSsoAccountMutation,
} from "~/client/api-client/@tanstack/react-query.gen";
import { Alert, AlertDescription } from "~/client/components/ui/alert";
import { Button } from "~/client/components/ui/button";
import { CardContent, CardDescription, CardTitle } from "~/client/components/ui/card";
import { parseError } from "~/client/lib/errors";
import { ConfirmActionDialog } from "./confirm-action-dialog";

function getLinkFailureMessage(error?: string) {
	switch (error) {
		case "SSO_LINK_ALREADY_LINKED":
			return "This provider account is already linked to Zerobyte.";
		case "EMAIL_NOT_VERIFIED":
		case "email_not_verified":
			return "Verify your email at the identity provider before linking.";
		case "SSO_LINK_UNAVAILABLE":
			return "This link attempt is unavailable. Start a new link.";
		case "invalid_provider":
		case "discovery_failed":
			return "Zerobyte could not complete sign-in with this provider. Ask your organization admin to check the SSO configuration.";
		default:
			return undefined;
	}
}

export function SsoAccountLinkSection() {
	const { ssoLink } = useSearch({ from: "/(dashboard)/settings/" });
	const navigate = useNavigate({ from: "/settings/" });
	const sectionHeading = useRef<HTMLDivElement>(null);

	const { data: providers, isError } = useQuery(getSsoAccountLinkProvidersOptions());

	function dismissConfirmation() {
		void navigate({
			search: (search) => ({ ...search, ssoLink: undefined }),
			replace: true,
		});
	}

	const startLink = useMutation({
		...startSsoAccountLinkMutation(),
		onSuccess: ({ url }) => {
			window.location.assign(url);
		},
		onError: (error) => {
			toast.error("Could not start SSO linking", { description: parseError(error)?.message });
		},
	});

	if (!providers?.length && !isError && !ssoLink) return null;

	return (
		<>
			<div ref={sectionHeading} tabIndex={-1} className="border-t border-border/50 bg-card-header p-6">
				<CardTitle className="flex items-center gap-2">
					<Link2 className="size-5" />
					Single Sign-On
				</CardTitle>
				<CardDescription className="mt-1.5">
					Link a provider you trust to sign in to your Zerobyte account.
				</CardDescription>
			</div>
			<CardContent className="space-y-3 p-6">
				{ssoLink?.kind === "failed" && <SsoLinkFailure code={ssoLink.code} description={ssoLink.description} />}
				{ssoLink?.kind === "confirm" && (
					<SsoLinkConfirmation
						key={ssoLink.linkId}
						linkId={ssoLink.linkId}
						onDismiss={dismissConfirmation}
						returnFocusRef={sectionHeading}
					/>
				)}
				{isError && <p role="alert">Could not load SSO providers.</p>}
				{providers?.map((provider) => (
					<div
						key={provider.providerId}
						className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-3"
					>
						<div className="min-w-0">
							<div className="font-medium">{provider.providerId}</div>
							<div className="break-all text-sm text-muted-foreground">{provider.issuer}</div>
						</div>
						{provider.linked ? (
							<div className="flex items-center gap-3">
								<span className="text-sm text-muted-foreground">Linked</span>
								<UnlinkSsoAccountButton
									providerId={provider.providerId}
									sectionHeading={sectionHeading}
								/>
							</div>
						) : (
							<Button
								type="button"
								size="sm"
								variant="outline"
								disabled={startLink.isPending}
								loading={
									startLink.isPending && startLink.variables?.body.providerId === provider.providerId
								}
								onClick={() => startLink.mutate({ body: { providerId: provider.providerId } })}
							>
								Link SSO
							</Button>
						)}
					</div>
				))}
			</CardContent>
		</>
	);
}

function UnlinkSsoAccountButton({
	providerId,
	sectionHeading,
}: {
	providerId: string;
	sectionHeading: RefObject<HTMLElement | null>;
}) {
	const [open, setOpen] = useState(false);
	const triggerRef = useRef<HTMLButtonElement>(null);

	const unlink = useMutation({
		...unlinkSsoAccountMutation(),
		onSuccess: () => {
			setOpen(false);
			toast.success("SSO provider unlinked");
		},
	});

	return (
		<>
			<Button
				ref={triggerRef}
				type="button"
				size="sm"
				variant="outline"
				aria-label={`Unlink ${providerId}`}
				onClick={() => {
					unlink.reset();
					setOpen(true);
				}}
			>
				Unlink
			</Button>
			<ConfirmActionDialog
				open={open}
				onOpenChange={setOpen}
				title={`Unlink ${providerId}?`}
				description="This removes the provider as a sign-in method for your Zerobyte account."
				confirmLabel="Unlink provider"
				variant="destructive"
				pending={unlink.isPending}
				disabled={unlink.isPending}
				lockDismissal={unlink.isPending}
				error={unlink.error ? (parseError(unlink.error)?.message ?? "Could not unlink this provider.") : null}
				returnFocusRef={triggerRef}
				getFallbackFocus={() => sectionHeading.current}
				onConfirm={() => unlink.mutate({ path: { providerId } })}
			/>
		</>
	);
}

function SsoLinkFailure({ code, description }: { code?: string; description?: string }) {
	const message = getLinkFailureMessage(code);

	return (
		<Alert variant="destructive">
			<AlertDescription>
				<p>{message ?? "SSO linking failed. Start a new link and try again."}</p>
				{!message && (code || description) && (
					<div className="mt-2 space-y-1 [overflow-wrap:anywhere]">
						{code && (
							<p>
								<strong>Error code</strong> <code className="whitespace-pre-wrap">{code}</code>
							</p>
						)}
						{description && (
							<p>
								<strong>Error description</strong>{" "}
								<code className="whitespace-pre-wrap">{description}</code>
							</p>
						)}
					</div>
				)}
			</AlertDescription>
		</Alert>
	);
}

function SsoLinkConfirmation({
	linkId,
	onDismiss,
	returnFocusRef,
}: {
	linkId: string;
	onDismiss: () => void;
	returnFocusRef: RefObject<HTMLElement | null>;
}) {
	const confirmation = useQuery({
		...getSsoAccountLinkConfirmationOptions({ path: { linkId } }),
		retry: false,
	});

	const confirmLink = useMutation({
		...confirmSsoAccountLinkMutation(),
		onSuccess: onDismiss,
	});

	if (confirmation.isPending) return <output>Checking the link attempt…</output>;
	if (confirmation.isError) return <SsoLinkFailure code="SSO_LINK_UNAVAILABLE" />;

	return (
		<ConfirmActionDialog
			open
			title="Confirm SSO link"
			description="The provider account below will become a sign-in method for your current Zerobyte account."
			confirmLabel="Confirm link"
			variant="primary"
			pending={confirmLink.isPending}
			lockDismissal={confirmLink.isPending}
			error={confirmLink.error ? (parseError(confirmLink.error)?.message ?? "Could not confirm the link.") : null}
			returnFocusRef={returnFocusRef}
			onOpenChange={(open) => {
				if (!open) onDismiss();
			}}
			onConfirm={() => confirmLink.mutate({ path: { linkId }, body: {} })}
		>
			<div className="min-w-0 [overflow-wrap:anywhere]">
				<p className="font-medium">{confirmation.data.email}</p>
				<p className="text-sm text-muted-foreground">
					{confirmation.data.providerId} · {confirmation.data.issuer}
				</p>
			</div>
		</ConfirmActionDialog>
	);
}
