import { createFileRoute, getRouteApi } from "@tanstack/react-router";
import { RouteError } from "~/client/components/route-error";
import { ProfileSettingsPage } from "~/client/modules/settings/routes/profile";
import { requireSettingsPage } from "~/client/modules/settings/settings-navigation";

const dashboardRoute = getRouteApi("/(dashboard)");

export const Route = createFileRoute("/(dashboard)/settings/profile")({
	component: RouteComponent,
	errorComponent: RouteError,
	beforeLoad: ({ context }) => requireSettingsPage(context, "profile"),
	staticData: {
		breadcrumb: () => [{ label: "Settings", href: "/settings" }, { label: "Profile" }],
	},
	head: () => ({
		meta: [{ title: "Zerobyte - Profile" }, { name: "description", content: "Your Zerobyte account details." }],
	}),
});

function RouteComponent() {
	const { user } = dashboardRoute.useLoaderData();

	return <ProfileSettingsPage user={user} />;
}
