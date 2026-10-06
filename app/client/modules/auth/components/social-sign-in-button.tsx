import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "~/client/components/ui/button";
import { authClient } from "~/client/lib/auth-client";
import { INSTANCE_SOCIAL_PROVIDER_NAMES, type InstanceSocialProvider } from "~/lib/instance-social-providers";

type Props = {
	provider: InstanceSocialProvider;
	callbackURL?: string;
	label?: string;
	linkAccount?: boolean;
};

export function SocialSignInButton({ provider, callbackURL = "/volumes", label, linkAccount = false }: Props) {
	const providerName = INSTANCE_SOCIAL_PROVIDER_NAMES[provider];
	const failureMessage = linkAccount ? `Failed to link ${providerName}` : `${providerName} sign-in failed`;

	const signIn = useMutation({
		mutationFn: async () => {
			const { error } = linkAccount
				? await authClient.linkSocial({
						provider,
						callbackURL,
						errorCallbackURL: "/settings/security?socialLink=error",
					})
				: await authClient.signIn.social({
						provider,
						callbackURL,
						newUserCallbackURL: "/download-recovery-key",
						errorCallbackURL: "/api/v1/auth/login-error",
					});

			if (error) {
				throw new Error(error.message ?? failureMessage);
			}
		},
		onError: (error) => {
			toast.error(failureMessage, { description: error.message });
		},
	});

	return (
		<Button
			type="button"
			variant="outline"
			className="w-full"
			loading={signIn.isPending}
			disabled={signIn.isPending}
			onClick={() => signIn.mutate()}
		>
			<span className="inline-flex items-center gap-2">
				<img
					src={`/images/auth/${provider}.svg`}
					alt=""
					aria-hidden="true"
					width={20}
					height={20}
					className={provider === "github" ? "size-5 shrink-0 dark:invert" : "size-5 shrink-0 rounded-sm"}
				/>
				{label ?? `Continue with ${providerName}`}
			</span>
		</Button>
	);
}
