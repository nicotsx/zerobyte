import { CreateUserDialog } from "../components/create-user-dialog";
import { SettingsPage, SettingsSection } from "../components/settings-layout";
import { UserManagement } from "../components/user-management";

type Props = {
	currentUser: { id: string } | undefined | null;
};

export function InstanceUsersSettingsPage({ currentUser }: Props) {
	return (
		<SettingsPage>
			<SettingsSection
				title="Users"
				description="Every account on this Zerobyte instance, across all organizations."
				action={<CreateUserDialog />}
			>
				<UserManagement currentUser={currentUser} />
			</SettingsSection>
		</SettingsPage>
	);
}
