import { useOrganizationContext } from "~/client/hooks/use-org-context";
import { usePermissions } from "~/client/hooks/use-permissions";
import { MachinesSection } from "../components/machines-section";

export function OrganizationMachinesSettingsPage() {
	const { activeOrganization } = useOrganizationContext();
	const permissions = usePermissions();

	// Permissions lag briefly behind an organization switch; listing machines before they catch up would be rejected.
	if (permissions.activeOrganizationId !== activeOrganization.id) return null;

	return <MachinesSection organizationId={activeOrganization.id} />;
}
