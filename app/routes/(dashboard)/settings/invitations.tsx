import { createFileRoute, getRouteApi } from "@tanstack/react-router";
import { getUserSsoInvitationsOptions } from "~/client/api-client/@tanstack/react-query.gen";
import { RouteError } from "~/client/components/route-error";
import { InvitationsSettingsPage } from "~/client/modules/settings/routes/invitations";
import { requireSettingsPage } from "~/client/modules/settings/settings-navigation";

const dashboardRoute = getRouteApi("/(dashboard)");

export const Route = createFileRoute("/(dashboard)/settings/invitations")({
	component: RouteComponent,
	errorComponent: RouteError,
	beforeLoad: ({ context }) => requireSettingsPage(context, "invitations"),
	loader: async ({ context }) => {
		await context.queryClient.ensureQueryData(getUserSsoInvitationsOptions());
	},
	staticData: {
		breadcrumb: () => [{ label: "Settings", href: "/settings" }, { label: "Invitations" }],
	},
	head: () => ({
		meta: [
			{ title: "Zerobyte - Invitations" },
			{ name: "description", content: "Organization invitations sent to your account." },
		],
	}),
});

function RouteComponent() {
	const { user } = dashboardRoute.useLoaderData();

	return <InvitationsSettingsPage userEmail={user?.email} />;
}
