import type { AppContext } from "~/context";
import { ConfigExportSection, RecoveryKeySection } from "../components/recovery-key-section";
import { SettingsPage } from "../components/settings-layout";

type Props = {
	appContext: AppContext;
};

export function OrganizationRecoverySettingsPage({ appContext }: Props) {
	const passwordAuthSupported = appContext.passwordAuthSupported;
	const hasPassword = appContext.user?.hasPassword === true;

	return (
		<SettingsPage>
			<RecoveryKeySection passwordAuthSupported={passwordAuthSupported} hasPassword={hasPassword} />
			<ConfigExportSection passwordAuthSupported={passwordAuthSupported} hasPassword={hasPassword} />
		</SettingsPage>
	);
}
