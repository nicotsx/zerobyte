import { ConfigExportDialog } from "./config-export-dialog";
import { RecoveryKeyDownloadDialog } from "./recovery-key-download-dialog";
import { SettingRow, SettingsSection } from "./settings-layout";

type Props = {
	passwordAuthSupported: boolean;
	hasPassword: boolean;
};

export function RecoveryKeySection({ passwordAuthSupported, hasPassword }: Props) {
	return (
		<SettingsSection
			title="Recovery key"
			description="The encryption password Restic uses to secure this organization's backups."
		>
			<SettingRow
				label="Recovery key file"
				description="Store it in a password manager or other encrypted storage. You need it to recover backup data if Zerobyte becomes unavailable."
			>
				<RecoveryKeyDownloadDialog passwordAuthSupported={passwordAuthSupported} hasPassword={hasPassword} />
			</SettingRow>
		</SettingsSection>
	);
}

export function ConfigExportSection({ passwordAuthSupported, hasPassword }: Props) {
	return (
		<SettingsSection
			title="Configuration export"
			description="A portable, encrypted copy of this organization's configuration. It does not include backup data."
		>
			<SettingRow
				label="Encrypted export"
				description="Import it during onboarding on a new Zerobyte instance using the export passphrase."
			>
				<ConfigExportDialog hasPassword={hasPassword} passwordAuthSupported={passwordAuthSupported} />
			</SettingRow>
		</SettingsSection>
	);
}
