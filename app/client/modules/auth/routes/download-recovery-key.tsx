import { useMutation } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { AlertTriangle, ArrowRight, CheckCircle2, Download, Upload } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { downloadResticPasswordMutation } from "~/client/api-client/@tanstack/react-query.gen";
import { enrollRecoveryPassword } from "~/client/api-client/sdk.gen";
import { AuthLayout } from "~/client/components/auth-layout";
import { Alert, AlertDescription, AlertTitle } from "~/client/components/ui/alert";
import { Button } from "~/client/components/ui/button";
import { Input } from "~/client/components/ui/input";
import { Label } from "~/client/components/ui/label";
import { downloadFile } from "~/client/lib/download";
import { ConfigImportForm } from "~/client/modules/auth/components/config-import-form";
import { SocialSignInButton } from "~/client/modules/auth/components/social-sign-in-button";
import { INSTANCE_SOCIAL_PROVIDER_NAMES, type InstanceSocialProvider } from "~/lib/instance-social-providers";
import { parseError } from "~/client/lib/errors";
import {
	RECOVERY_KEY_DOWNLOAD_SKIPPED_COOKIE_MAX_AGE,
	RECOVERY_KEY_DOWNLOAD_SKIPPED_COOKIE_NAME,
} from "~/lib/recovery-key-skip";

class SignInRequiredError extends Error {}

const RECOVERY_KEY_PASSWORD_REQUIRED_MESSAGE =
	"Downloading the recovery key requires a local password. Ask an operator to run `docker exec -it zerobyte bun run cli reset-password` for your user, then sign in with that password and try again.";

type Props = {
	configurationImportAllowed?: boolean;
	passwordAuthSupported: boolean;
	hasPassword: boolean;
	recoveryProviders: InstanceSocialProvider[];
	userId: string | null;
	runtime: "server" | "desktop";
};

export function DownloadRecoveryKeyPage({
	configurationImportAllowed = true,
	passwordAuthSupported,
	hasPassword,
	recoveryProviders,
	userId,
	runtime,
}: Props) {
	const navigate = useNavigate();

	const [password, setPassword] = useState("");
	const [passwordEnrolled, setPasswordEnrolled] = useState(false);
	const [blockedMessage, setBlockedMessage] = useState<string | null>(null);
	const [importWarnings, setImportWarnings] = useState<string[] | null>(null);

	const isDesktopRuntime = runtime === "desktop";
	const needsEnrollment = recoveryProviders.length > 0 && !hasPassword && !passwordEnrolled;
	const passwordAvailable = hasPassword || passwordEnrolled;

	const goToVolumes = () => {
		void navigate({ to: "/volumes", replace: true });
	};

	const downloadResticPassword = useMutation({
		...downloadResticPasswordMutation(),
		onSuccess: (data) => {
			downloadFile({
				content: data,
				contentType: "text/plain",
				fileName: "restic.pass",
			});

			toast.success("Recovery key downloaded successfully!");
			setBlockedMessage(null);
			goToVolumes();
		},
		onError: (error) => {
			const message = parseError(error)?.message;
			setBlockedMessage(message?.includes("local password") ? message : null);
			toast.error("Failed to download recovery key", { description: message });
		},
	});

	const enrollPassword = useMutation({
		mutationFn: async (password: string) => {
			const { response, error } = await enrollRecoveryPassword({ body: { password } });
			if (response?.status === 401) throw new SignInRequiredError();
			if (error) throw error;
		},
		onSuccess: () => {
			setPasswordEnrolled(true);
			downloadResticPassword.mutate({ body: { password } });
		},
		onError: (error) => {
			if (error instanceof SignInRequiredError) return;

			const message = parseError(error)?.message;

			toast.error("Failed to set recovery password", { description: message });
		},
	});

	const isPending = downloadResticPassword.isPending || enrollPassword.isPending;
	const requiresSignIn = needsEnrollment && enrollPassword.error instanceof SignInRequiredError;

	const handleSubmit = (event: React.SubmitEvent) => {
		event.preventDefault();
		if (requiresSignIn) return;

		if (passwordAuthSupported && !password) {
			toast.error("Password is required");
			return;
		}

		setBlockedMessage(null);
		if (needsEnrollment) {
			enrollPassword.mutate(password);
			return;
		}

		const accountPassword = passwordAuthSupported ? password : "";

		downloadResticPassword.mutate({
			body: { password: accountPassword },
		});
	};

	const handleSkip = () => {
		if (!userId) return;

		document.cookie = `${RECOVERY_KEY_DOWNLOAD_SKIPPED_COOKIE_NAME}=${userId}; path=/; max-age=${RECOVERY_KEY_DOWNLOAD_SKIPPED_COOKIE_MAX_AGE}`;
		goToVolumes();
	};

	if (importWarnings !== null) {
		const hasWarnings = importWarnings.length > 0;
		const description = hasWarnings
			? "Your configuration was imported, but some items need your attention."
			: "Your configuration is ready to use.";
		const alertVariant = hasWarnings ? "warning" : "success";
		const alertTitle = hasWarnings ? "Review required" : "Import complete";
		const continueLabel = hasWarnings ? "I understand, continue" : "Continue";

		return (
			<AuthLayout title="Configuration imported" description={description}>
				<div className="space-y-6">
					<Alert variant={alertVariant}>
						{hasWarnings ? <AlertTriangle className="size-5" /> : <CheckCircle2 className="size-5" />}
						<AlertTitle>{alertTitle}</AlertTitle>
						<AlertDescription className="space-y-3">
							{hasWarnings ? (
								<>
									<p>
										The export contains settings and credentials, not backup data. Restore or mount
										these local resources before using them:
									</p>
									<ul className="list-disc space-y-2 break-words pl-5">
										{importWarnings.map((warning) => (
											<li key={warning}>{warning}</li>
										))}
									</ul>
									<p>Affected schedules stay disabled until you validate their paths.</p>
								</>
							) : (
								<p>Your repositories, volumes, schedules, and notifications were imported.</p>
							)}
						</AlertDescription>
					</Alert>

					<Button variant="primary" className="w-full" onClick={goToVolumes}>
						{continueLabel}
						<ArrowRight className="ml-2 size-4" />
					</Button>
				</div>
			</AuthLayout>
		);
	}

	return (
		<AuthLayout
			title="Download Your Recovery Key"
			description="This is a critical step to ensure you can recover your backups"
		>
			{isDesktopRuntime && (
				<Alert variant="warning" className="mb-3">
					<AlertTriangle className="size-5" />
					<AlertTitle>Zerobyte</AlertTitle>
					<AlertDescription>
						This desktop app is an early Alpha. Expect changes, verify restores, and keep this recovery key
						somewhere outside the app.
					</AlertDescription>
				</Alert>
			)}
			<Alert variant="warning" className="mb-6">
				<AlertTriangle className="size-5" />
				<AlertTitle>Important: Save This File Securely</AlertTitle>
				<AlertDescription>
					Your Restic password is essential for recovering your backup data. If you previously downloaded this
					file, make sure the contents of the new one matches the previous one. If you have any doubt, keep
					both copies safely. If you lose access to this server without this file, your backups will be
					unrecoverable. Store it in a password manager or encrypted storage.
				</AlertDescription>
			</Alert>

			<form onSubmit={handleSubmit} className="space-y-4">
				{passwordAuthSupported && ((!passwordAvailable && !needsEnrollment) || blockedMessage) && (
					<Alert variant="warning">
						<AlertTriangle className="size-5" />
						<AlertTitle>Local password required</AlertTitle>
						<AlertDescription>{blockedMessage ?? RECOVERY_KEY_PASSWORD_REQUIRED_MESSAGE}</AlertDescription>
					</Alert>
				)}

				{passwordAuthSupported && (passwordAvailable || needsEnrollment) && (
					<div className="space-y-2">
						<Label htmlFor="password">
							{needsEnrollment ? "Create Your Recovery Password" : "Confirm Your Password"}
						</Label>
						<Input
							id="password"
							type="password"
							value={password}
							onChange={(event) => setPassword(event.target.value)}
							placeholder="Enter your password"
							required
							minLength={needsEnrollment ? 8 : undefined}
							maxLength={needsEnrollment ? 128 : undefined}
							autoComplete={needsEnrollment ? "new-password" : "current-password"}
							disabled={isPending}
						/>
						<p className="text-xs text-muted-foreground">
							{needsEnrollment
								? "Choose a local password to authorize recovery key downloads and encrypted configuration exports. Keep it in your password manager."
								: "Enter your account password to download the recovery key"}
						</p>
					</div>
				)}

				{requiresSignIn && (
					<Alert variant="warning">
						<AlertTriangle className="size-5" />
						<AlertTitle>Sign in again to continue</AlertTitle>
						<AlertDescription className="space-y-3">
							<p>
								For your security, setting a recovery password requires a recent sign-in. Sign in again,
								then return here to create your password and download your recovery key.
							</p>
							{recoveryProviders.map((provider) => (
								<SocialSignInButton
									key={provider}
									provider={provider}
									callbackURL="/download-recovery-key"
									label={`Sign in with ${INSTANCE_SOCIAL_PROVIDER_NAMES[provider]} again`}
								/>
							))}
						</AlertDescription>
					</Alert>
				)}

				<div className="flex flex-col gap-2">
					{(!passwordAuthSupported || passwordAvailable || needsEnrollment) && (
						<Button type="submit" loading={isPending} disabled={requiresSignIn} className="w-full">
							<Download size={16} className="mr-2" />
							{needsEnrollment ? "Set Password & Download Recovery Key" : "Download Recovery Key"}
						</Button>
					)}
					<Button type="button" variant="ghost" onClick={handleSkip} disabled={isPending} className="w-full">
						Skip
					</Button>
				</div>
			</form>

			{configurationImportAllowed && (
				<>
					<div className="my-6 border-t border-border/60" />

					<details>
						<Button asChild variant="link" className="list-none px-0">
							<summary>
								<Upload className="mr-2 size-4" />
								Import configuration
							</summary>
						</Button>
						<div className="mt-6">
							<ConfigImportForm onSuccess={setImportWarnings} />
						</div>
					</details>
				</>
			)}
		</AuthLayout>
	);
}
