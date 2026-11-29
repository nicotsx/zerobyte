import { usePermissions } from "~/client/hooks/use-permissions";
import { OrgInvitationsSection } from "../components/org-invitations-section";
import { OrgMembersSection } from "../components/org-members-section";
import { SettingsPage } from "../components/settings-layout";

export function OrganizationMembersSettingsPage() {
	const permissions = usePermissions();

	return (
		<SettingsPage>
			<OrgMembersSection />
			{permissions.can("sso.manage") && <OrgInvitationsSection />}
		</SettingsPage>
	);
}
