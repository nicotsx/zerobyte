import { createFileRoute, redirect } from "@tanstack/react-router";
import { CreateSsoProviderPage } from "~/client/modules/sso/routes/create-sso-provider";

export const Route = createFileRoute("/(dashboard)/settings/organization/sso/new")({
	component: RouteComponent,
	errorComponent: () => <div>Failed to load SSO registration</div>,
	beforeLoad: ({ context }) => {
		if (!context.permissions["ssoProvider.create"]) {
			throw redirect({ to: "/settings", replace: true });
		}
	},
	staticData: {
		breadcrumb: () => [
			{ label: "Settings", href: "/settings" },
			{ label: "Single sign-on", href: "/settings/organization/sso" },
			{ label: "Register provider" },
		],
	},
	head: () => ({
		meta: [
			{ title: "Zerobyte - Register SSO Provider" },
			{
				name: "description",
				content: "Register a new OIDC identity provider for organization sign-in.",
			},
		],
	}),
});

function RouteComponent() {
	return <CreateSsoProviderPage />;
}
