import { createFileRoute } from "@tanstack/react-router";
import {
	getPasswordLoginStatusOptions,
	getRegistrationStatusOptions,
} from "~/client/api-client/@tanstack/react-query.gen";
import { RouteError } from "~/client/components/route-error";
import { InstanceAuthenticationSettingsPage } from "~/client/modules/settings/routes/instance-authentication";
import { requireSettingsPage } from "~/client/modules/settings/settings-navigation";

export const Route = createFileRoute("/(dashboard)/settings/instance/authentication")({
	component: RouteComponent,
	errorComponent: RouteError,
	beforeLoad: ({ context }) => requireSettingsPage(context, "instanceAuthentication"),
	loader: async ({ context }) => {
		let registrationStatusPromise;
		if (context.permissions["registration.manage"]) {
			registrationStatusPromise = context.queryClient.ensureQueryData(getRegistrationStatusOptions());
		}

		let passwordLoginStatusPromise;
		if (context.permissions["passwordLogin.manage"]) {
			passwordLoginStatusPromise = context.queryClient.ensureQueryData(getPasswordLoginStatusOptions());
		}

		await Promise.all([registrationStatusPromise, passwordLoginStatusPromise]);
	},
	staticData: {
		breadcrumb: () => [{ label: "Settings", href: "/settings" }, { label: "Authentication" }],
	},
	head: () => ({
		meta: [
			{ title: "Zerobyte - Authentication" },
			{ name: "description", content: "Control registration and sign-in methods for this instance." },
		],
	}),
});

function RouteComponent() {
	return <InstanceAuthenticationSettingsPage />;
}
