import { DateTimeFormatSection } from "../components/date-time-format-section";
import { SettingsPage } from "../components/settings-layout";

export function PreferencesSettingsPage() {
	return (
		<SettingsPage>
			<DateTimeFormatSection />
		</SettingsPage>
	);
}
