import { createFileRoute, getRouteApi } from "@tanstack/react-router";
import { getAdminUsersOptions } from "~/client/api-client/@tanstack/react-query.gen";
import { RouteError } from "~/client/components/route-error";
import { InstanceUsersSettingsPage } from "~/client/modules/settings/routes/instance-users";
import { requireSettingsPage } from "~/client/modules/settings/settings-navigation";

const dashboardRoute = getRouteApi("/(dashboard)");

export const Route = createFileRoute("/(dashboard)/settings/instance/users")({
	component: RouteComponent,
	errorComponent: RouteError,
	beforeLoad: ({ context }) => requireSettingsPage(context, "instanceUsers"),
	loader: async ({ context }) => {
		await context.queryClient.ensureQueryData(getAdminUsersOptions());
	},
	staticData: {
		breadcrumb: () => [{ label: "Settings", href: "/settings" }, { label: "Users" }],
	},
	head: () => ({
		meta: [
			{ title: "Zerobyte - Users" },
			{ name: "description", content: "Manage every user account on this instance." },
		],
	}),
});

function RouteComponent() {
	const { user } = dashboardRoute.useLoaderData();

	return <InstanceUsersSettingsPage currentUser={user} />;
}
