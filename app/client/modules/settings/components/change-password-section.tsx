import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "~/client/components/ui/button";
import { Input } from "~/client/components/ui/input";
import { Label } from "~/client/components/ui/label";
import { authClient } from "~/client/lib/auth-client";
import { logger } from "~/client/lib/logger";
import { SettingsSection } from "./settings-layout";

const MINIMUM_PASSWORD_LENGTH = 8;

export function ChangePasswordSection() {
	const navigate = useNavigate();

	const [currentPassword, setCurrentPassword] = useState("");
	const [newPassword, setNewPassword] = useState("");
	const [confirmPassword, setConfirmPassword] = useState("");
	const [isChangingPassword, setIsChangingPassword] = useState(false);

	const handleLogout = async () => {
		await authClient.signOut({
			fetchOptions: {
				onSuccess: () => {
					void navigate({ to: "/login", replace: true });
				},
				onError: ({ error }) => {
					logger.error(error);
					toast.error("Logout failed", { description: error.message });
				},
			},
		});
	};

	const handleChangePassword = async (event: React.SubmitEvent) => {
		event.preventDefault();

		if (newPassword !== confirmPassword) {
			toast.error("Passwords do not match");
			return;
		}
		if (newPassword.length < MINIMUM_PASSWORD_LENGTH) {
			toast.error(`Password must be at least ${MINIMUM_PASSWORD_LENGTH} characters long`);
			return;
		}

		await authClient.changePassword({
			newPassword,
			currentPassword,
			revokeOtherSessions: true,
			fetchOptions: {
				onSuccess: () => {
					toast.success("Password changed successfully. You will be logged out.");
					setTimeout(() => {
						void handleLogout();
					}, 1500);
				},
				onError: ({ error }) => {
					toast.error("Failed to change password", { description: error.message });
				},
				onRequest: () => {
					setIsChangingPassword(true);
				},
				onResponse: () => {
					setIsChangingPassword(false);
				},
			},
		});
	};

	return (
		<SettingsSection
			title="Password"
			description="Changing your password signs you out of this and every other session."
		>
			<form onSubmit={handleChangePassword} className="max-w-md space-y-4">
				<div className="space-y-2">
					<Label htmlFor="current-password">Current password</Label>
					<Input
						id="current-password"
						type="password"
						autoComplete="current-password"
						value={currentPassword}
						onChange={(event) => setCurrentPassword(event.target.value)}
						required
					/>
				</div>
				<div className="space-y-2">
					<Label htmlFor="new-password">New password</Label>
					<Input
						id="new-password"
						type="password"
						autoComplete="new-password"
						value={newPassword}
						onChange={(event) => setNewPassword(event.target.value)}
						required
						minLength={MINIMUM_PASSWORD_LENGTH}
					/>
					<p className="text-xs text-muted-foreground">
						Must be at least {MINIMUM_PASSWORD_LENGTH} characters long
					</p>
				</div>
				<div className="space-y-2">
					<Label htmlFor="confirm-password">Confirm new password</Label>
					<Input
						id="confirm-password"
						type="password"
						autoComplete="new-password"
						value={confirmPassword}
						onChange={(event) => setConfirmPassword(event.target.value)}
						required
						minLength={MINIMUM_PASSWORD_LENGTH}
					/>
				</div>

				<Button type="submit" variant="primary" loading={isChangingPassword}>
					Change password
				</Button>
			</form>
		</SettingsSection>
	);
}
