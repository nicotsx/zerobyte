import { createFileRoute, getRouteApi } from "@tanstack/react-router";
import { z } from "zod";
import { RouteError } from "~/client/components/route-error";
import { SecuritySettingsPage } from "~/client/modules/settings/routes/security";
import { ssoLinkOutcomeSchema } from "~/lib/sso-link-outcome";
import { requireSettingsPage } from "~/client/modules/settings/settings-navigation";

const dashboardRoute = getRouteApi("/(dashboard)");

export const Route = createFileRoute("/(dashboard)/settings/security")({
	component: RouteComponent,
	errorComponent: RouteError,
	validateSearch: z.object({
		socialLink: z.literal("error").optional().catch(undefined),
		ssoLink: ssoLinkOutcomeSchema.optional().catch(undefined),
	}),
	beforeLoad: ({ context }) => requireSettingsPage(context, "security"),
	staticData: {
		breadcrumb: () => [{ label: "Settings", href: "/settings" }, { label: "Security" }],
	},
	head: () => ({
		meta: [
			{ title: "Zerobyte - Security" },
			{
				name: "description",
				content: "Password, two-factor authentication, passkeys and linked sign-in providers.",
			},
		],
	}),
});

function RouteComponent() {
	const { user } = dashboardRoute.useLoaderData();

	return <SecuritySettingsPage user={user} />;
}
