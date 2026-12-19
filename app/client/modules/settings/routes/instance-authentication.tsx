import { useMutation, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { toast } from "sonner";
import {
	getPasswordLoginStatusOptions,
	getRegistrationStatusOptions,
	setPasswordLoginStatusMutation,
	setRegistrationStatusMutation,
} from "~/client/api-client/@tanstack/react-query.gen";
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
import { Switch } from "~/client/components/ui/switch";
import { usePermissions } from "~/client/hooks/use-permissions";
import { parseError } from "~/client/lib/errors";
import { SettingRow, SettingRows, SettingsPage, SettingsSection } from "../components/settings-layout";

export function InstanceAuthenticationSettingsPage() {
	const permissions = usePermissions();

	return (
		<SettingsPage>
			{permissions.can("registration.manage") && (
				<SettingsSection title="Sign-up">
					<RegistrationSetting />
				</SettingsSection>
			)}

			<SettingsSection title="Sign-in methods">
				<SettingRows>
					{permissions.can("passwordLogin.manage") && <PasswordLoginSetting />}
					<SettingRow
						label="Single sign-on"
						description="Identity providers are registered per organization, not for the whole instance."
					>
						{permissions.can("sso.manage") && (
							<Link to="/settings/organization/sso" className="text-sm underline underline-offset-4">
								Organization single sign-on
							</Link>
						)}
					</SettingRow>
				</SettingRows>
			</SettingsSection>
		</SettingsPage>
	);
}

function RegistrationSetting() {
	const registrationStatus = useSuspenseQuery(getRegistrationStatusOptions());

	const updateRegistrationStatus = useMutation({
		...setRegistrationStatusMutation(),
		onSuccess: () => {
			toast.success("Registration settings updated");
		},
		onError: (error) => {
			toast.error("Failed to update registration settings", { description: parseError(error)?.message });
		},
	});

	return (
		<SettingRow
			label="New user registrations"
			htmlFor="enable-registrations"
			description="When enabled, anyone who can reach this instance can sign up with a password."
		>
			<Switch
				id="enable-registrations"
				checked={registrationStatus.data.enabled}
				onCheckedChange={(checked) => updateRegistrationStatus.mutate({ body: { enabled: checked } })}
				disabled={updateRegistrationStatus.isPending}
			/>
		</SettingRow>
	);
}

function PasswordLoginSetting() {
	const [showDisableConfirmation, setShowDisableConfirmation] = useState(false);

	const passwordLoginStatus = useSuspenseQuery(getPasswordLoginStatusOptions());

	const updatePasswordLoginStatus = useMutation({
		...setPasswordLoginStatusMutation(),
		onSuccess: () => {
			toast.success("Login settings updated");
		},
		onError: (error) => {
			toast.error("Failed to update login settings", { description: parseError(error)?.message });
		},
	});

	const setPasswordLoginDisabled = (disabled: boolean) => {
		updatePasswordLoginStatus.mutate({ body: { disabled } });
	};

	const handleCheckedChange = (checked: boolean) => {
		if (checked) {
			setPasswordLoginDisabled(false);
			return;
		}

		setShowDisableConfirmation(true);
	};

	return (
		<>
			<SettingRow
				label="Password login"
				htmlFor="enable-password-login"
				description="When disabled, the username and password form is hidden on the login page. Users can still sign in with SSO or passkeys."
			>
				<Switch
					id="enable-password-login"
					checked={!passwordLoginStatus.data.disabled}
					onCheckedChange={handleCheckedChange}
					disabled={updatePasswordLoginStatus.isPending}
				/>
			</SettingRow>

			<AlertDialog open={showDisableConfirmation} onOpenChange={setShowDisableConfirmation}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Disable password login?</AlertDialogTitle>
						<AlertDialogDescription>
							If you do not have SSO or a passkey configured, disabling password login can lock you out of
							this instance. You can recover by running&nbsp;
							<code>docker exec -it zerobyte bun run cli enable-password-login</code> on the server.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction onClick={() => setPasswordLoginDisabled(true)}>
							Disable password login
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</>
	);
}
