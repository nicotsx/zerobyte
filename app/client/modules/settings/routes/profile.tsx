import type { AppContext } from "~/context";
import { SettingRow, SettingRows, SettingsPage, SettingsSection } from "../components/settings-layout";

type Props = {
	user: AppContext["user"];
};

export function ProfileSettingsPage({ user }: Props) {
	return (
		<SettingsPage>
			<SettingsSection
				title="Account details"
				description="Set when the account was created. They cannot be changed here."
			>
				<SettingRows>
					<SettingRow label="Name">
						<p className="text-sm text-muted-foreground">{user?.name}</p>
					</SettingRow>
					<SettingRow label="Username">
						<p className="font-mono text-sm text-muted-foreground">{user?.username}</p>
					</SettingRow>
					<SettingRow label="Email">
						<p className="text-sm break-all text-muted-foreground">{user?.email}</p>
					</SettingRow>
				</SettingRows>
			</SettingsSection>
		</SettingsPage>
	);
}
