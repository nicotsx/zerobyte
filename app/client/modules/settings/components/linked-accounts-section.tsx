import { useQuery } from "@tanstack/react-query";
import { useSearch } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { Alert, AlertDescription } from "~/client/components/ui/alert";
import { Button } from "~/client/components/ui/button";
import { SocialSignInButton } from "~/client/modules/auth/components/social-sign-in-button";
import { INSTANCE_SOCIAL_PROVIDER_NAMES } from "~/lib/instance-social-providers";
import { getLinkedSocialAccounts } from "~/server/lib/functions/linked-social-accounts";
import { SettingsSection } from "./settings-layout";

export function LinkedAccountsSection() {
	const search = useSearch({ from: "/(dashboard)/settings/security" });
	const getAccounts = useServerFn(getLinkedSocialAccounts);
	const accounts = useQuery({ queryKey: ["linked-social-accounts"], queryFn: getAccounts });

	if (!accounts.isError && !accounts.data?.length && search.socialLink !== "error") return null;

	return (
		<SettingsSection
			title="Linked accounts"
			description="Use a provider with a verified email that matches your account."
			contentClassName="space-y-4"
		>
			{search.socialLink === "error" && (
				<Alert variant="destructive">
					<AlertDescription>
						Account linking failed. Sign in again and use a verified provider email matching your account.
						The provider account must not already belong to another user.
					</AlertDescription>
				</Alert>
			)}
			{accounts.isError && (
				<Alert variant="destructive">
					<AlertDescription>
						Could not load linked accounts.
						<Button onClick={() => accounts.refetch()}>Retry</Button>
					</AlertDescription>
				</Alert>
			)}
			{accounts.isSuccess && accounts.data.length > 0 && (
				<ul className="divide-y divide-border/50 rounded-md border border-border/50">
					{accounts.data.map(({ provider, linked }) => {
						const name = INSTANCE_SOCIAL_PROVIDER_NAMES[provider];

						return (
							<li key={provider} className="flex items-center justify-between gap-4 p-3">
								<p className="text-sm font-medium">{name}</p>
								{linked ? (
									<p className="text-sm text-muted-foreground">Linked</p>
								) : (
									<div>
										<SocialSignInButton
											provider={provider}
											label={`Link ${name}`}
											callbackURL="/settings/security"
											linkAccount
										/>
									</div>
								)}
							</li>
						);
					})}
				</ul>
			)}
		</SettingsSection>
	);
}
