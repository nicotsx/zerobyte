import { createFileRoute } from "@tanstack/react-router";
import { RouteError } from "~/client/components/route-error";
import { OrganizationGeneralSettingsPage } from "~/client/modules/settings/routes/organization-general";
import { requireSettingsPage } from "~/client/modules/settings/settings-navigation";

export const Route = createFileRoute("/(dashboard)/settings/organization/general")({
	component: RouteComponent,
	errorComponent: RouteError,
	beforeLoad: ({ context }) => requireSettingsPage(context, "organizationGeneral"),
	staticData: {
		breadcrumb: () => [{ label: "Settings", href: "/settings" }, { label: "General" }],
	},
	head: () => ({
		meta: [
			{ title: "Zerobyte - Organization settings" },
			{ name: "description", content: "Reference details for the active organization." },
		],
	}),
});

function RouteComponent() {
	return <OrganizationGeneralSettingsPage />;
}
