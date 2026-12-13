import { ConfigExportDialog } from "./config-export-dialog";
import { ConfigImportDialog } from "./config-import-dialog";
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
			title="Configuration export and import"
			description="A portable, encrypted copy of this organization's configuration. It does not include backup data."
		>
			<SettingRow
				label="Encrypted export"
				description="Keep the export and its passphrase in separate, secure places."
			>
				<ConfigExportDialog hasPassword={hasPassword} passwordAuthSupported={passwordAuthSupported} />
			</SettingRow>
			<SettingRow
				label="Encrypted import"
				description="Replace this organization’s configuration and recovery key. This permanently deletes task history."
			>
				<ConfigImportDialog />
			</SettingRow>
		</SettingsSection>
	);
}
