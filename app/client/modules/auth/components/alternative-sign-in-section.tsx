import type { InstanceSocialProvider } from "~/lib/instance-social-providers";
import { useSuspenseQuery } from "@tanstack/react-query";
import { getPublicSsoProvidersOptions } from "~/client/api-client/@tanstack/react-query.gen";
import { SsoLoginButtons } from "~/client/modules/sso/components/sso-login-buttons";
import { PasskeySignInButton } from "./passkey-sign-in-button";
import { SocialSignInButton } from "./social-sign-in-button";

type AlternativeSignInSectionProps = {
	passwordLoginEnabled: boolean;
	hasPasskeySignIn: boolean;
	socialProviders: InstanceSocialProvider[];
	onPasskeySignIn: () => Promise<void>;
};

export function AlternativeSignInSection({
	passwordLoginEnabled,
	hasPasskeySignIn,
	socialProviders,
	onPasskeySignIn,
}: AlternativeSignInSectionProps) {
	const { data: ssoProviders } = useSuspenseQuery({
		...getPublicSsoProvidersOptions(),
	});

	if (ssoProviders.providers.length === 0 && !hasPasskeySignIn && socialProviders.length === 0) {
		return null;
	}

	return (
		<div className="space-y-3">
			{passwordLoginEnabled && (
				<p className="border-t border-border/60 pt-4 text-sm font-medium">Alternative Sign-in</p>
			)}
			<div className="flex flex-col gap-2">
				{socialProviders.map((provider) => (
					<SocialSignInButton key={provider} provider={provider} />
				))}
				{hasPasskeySignIn && <PasskeySignInButton onSignIn={onPasskeySignIn} />}
				<SsoLoginButtons providers={ssoProviders.providers} />
			</div>
		</div>
	);
}
