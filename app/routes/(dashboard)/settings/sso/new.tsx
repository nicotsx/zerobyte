import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/(dashboard)/settings/sso/new")({
	beforeLoad: () => {
		throw redirect({ to: "/settings/organization/sso/new", replace: true });
	},
});
