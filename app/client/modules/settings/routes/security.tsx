import { LinkedAccountsSection } from "../components/linked-accounts-section";
import { usePermissions } from "~/client/hooks/use-permissions";
import type { AppContext } from "~/context";
import { ChangePasswordSection } from "../components/change-password-section";
import { PasskeysSection } from "../components/passkeys-section";
import { SettingsPage } from "../components/settings-layout";
import { SsoAccountLinkSection } from "../components/sso-account-link-section";
import { TwoFactorSection } from "../components/two-factor-section";

type Props = {
	user: AppContext["user"];
};

export function SecuritySettingsPage({ user }: Props) {
	const permissions = usePermissions();

	return (
		<SettingsPage>
			{user?.hasPassword && <ChangePasswordSection />}
			<TwoFactorSection twoFactorEnabled={user?.twoFactorEnabled} />
			<PasskeysSection />
			<LinkedAccountsSection />
			{permissions.hasRuntimeFeature("ssoManagement") && <SsoAccountLinkSection />}
		</SettingsPage>
	);
}
