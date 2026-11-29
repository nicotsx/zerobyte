import { createFileRoute } from "@tanstack/react-router";
import { RouteError } from "~/client/components/route-error";
import { PreferencesSettingsPage } from "~/client/modules/settings/routes/preferences";
import { requireSettingsPage } from "~/client/modules/settings/settings-navigation";

export const Route = createFileRoute("/(dashboard)/settings/preferences")({
	component: RouteComponent,
	errorComponent: RouteError,
	beforeLoad: ({ context }) => requireSettingsPage(context, "preferences"),
	staticData: {
		breadcrumb: () => [{ label: "Settings", href: "/settings" }, { label: "Preferences" }],
	},
	head: () => ({
		meta: [{ title: "Zerobyte - Preferences" }, { name: "description", content: "Personal display preferences." }],
	}),
});

function RouteComponent() {
	return <PreferencesSettingsPage />;
}
