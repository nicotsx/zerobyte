import { createFileRoute, getRouteApi } from "@tanstack/react-router";
import { RouteError } from "~/client/components/route-error";
import { OrganizationRecoverySettingsPage } from "~/client/modules/settings/routes/organization-recovery";
import { requireSettingsPage } from "~/client/modules/settings/settings-navigation";

const dashboardRoute = getRouteApi("/(dashboard)");

export const Route = createFileRoute("/(dashboard)/settings/organization/recovery")({
	component: RouteComponent,
	errorComponent: RouteError,
	beforeLoad: ({ context }) => requireSettingsPage(context, "organizationRecovery"),
	staticData: {
		breadcrumb: () => [{ label: "Settings", href: "/settings" }, { label: "Recovery & export" }],
	},
	head: () => ({
		meta: [
			{ title: "Zerobyte - Recovery & export" },
			{ name: "description", content: "Download the recovery key and export the organization configuration." },
		],
	}),
});

function RouteComponent() {
	const appContext = dashboardRoute.useLoaderData();

	return <OrganizationRecoverySettingsPage appContext={appContext} />;
}
