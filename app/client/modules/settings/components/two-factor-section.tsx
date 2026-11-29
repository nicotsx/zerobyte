import { useState } from "react";
import { Button } from "~/client/components/ui/button";
import { Badge } from "~/client/components/ui/badge";
import { TwoFactorSetupDialog } from "./two-factor-setup-dialog";
import { TwoFactorDisableDialog } from "./two-factor-disable-dialog";
import { BackupCodesDialog } from "./backup-codes-dialog";
import { SettingRow, SettingsSection } from "./settings-layout";

type TwoFactorSectionProps = {
	twoFactorEnabled?: boolean | null;
};

export const TwoFactorSection = ({ twoFactorEnabled }: TwoFactorSectionProps) => {
	const [setupDialogOpen, setSetupDialogOpen] = useState(false);
	const [disableDialogOpen, setDisableDialogOpen] = useState(false);
	const [backupCodesDialogOpen, setBackupCodesDialogOpen] = useState(false);

	const handleSuccess = async () => {
		window.location.reload();
	};

	return (
		<>
			<SettingsSection
				title="Two-factor authentication"
				description="Require a code from your authenticator app in addition to your password."
			>
				<SettingRow
					label="Authenticator app"
					description="Backup codes let you sign in if you lose access to your authenticator."
				>
					<div className="flex flex-wrap items-center gap-3">
						{twoFactorEnabled && (
							<Badge variant="outline" className="border-success/40 text-success">
								Enabled
							</Badge>
						)}
						{!twoFactorEnabled && <Badge variant="secondary">Disabled</Badge>}

						{!twoFactorEnabled && <Button onClick={() => setSetupDialogOpen(true)}>Enable 2FA</Button>}
						{twoFactorEnabled && (
							<>
								<Button variant="outline" onClick={() => setBackupCodesDialogOpen(true)}>
									Backup Codes
								</Button>
								<Button variant="destructive" onClick={() => setDisableDialogOpen(true)}>
									Disable 2FA
								</Button>
							</>
						)}
					</div>
				</SettingRow>
			</SettingsSection>

			<TwoFactorSetupDialog open={setupDialogOpen} onOpenChange={setSetupDialogOpen} onSuccess={handleSuccess} />

			<TwoFactorDisableDialog
				open={disableDialogOpen}
				onOpenChange={setDisableDialogOpen}
				onSuccess={handleSuccess}
			/>

			<BackupCodesDialog open={backupCodesDialogOpen} onOpenChange={setBackupCodesDialogOpen} />
		</>
	);
};
