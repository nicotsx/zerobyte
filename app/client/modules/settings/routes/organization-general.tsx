import { Input } from "~/client/components/ui/input";
import { useOrganizationContext } from "~/client/hooks/use-org-context";
import { SettingRow, SettingRows, SettingsPage, SettingsSection } from "../components/settings-layout";

export function OrganizationGeneralSettingsPage() {
	const { activeOrganization } = useOrganizationContext();

	return (
		<SettingsPage>
			<SettingsSection title="Organization details">
				<SettingRows>
					<SettingRow label="Name">
						<p className="text-sm text-muted-foreground">{activeOrganization.name}</p>
					</SettingRow>
					<SettingRow
						label="Organization ID"
						htmlFor="organization-id"
						description="Identifies this organization in API requests and support conversations."
					>
						<Input
							id="organization-id"
							value={activeOrganization.id}
							readOnly
							className="w-full font-mono text-sm sm:w-80"
							onClick={(event) => event.currentTarget.select()}
						/>
					</SettingRow>
				</SettingRows>
			</SettingsSection>
		</SettingsPage>
	);
}
