import { createFileRoute } from "@tanstack/react-router";
import { getOrgMembersOptions, getSsoSettingsOptions } from "~/client/api-client/@tanstack/react-query.gen";
import { RouteError } from "~/client/components/route-error";
import { OrganizationMembersSettingsPage } from "~/client/modules/settings/routes/organization-members";
import { requireSettingsPage } from "~/client/modules/settings/settings-navigation";

export const Route = createFileRoute("/(dashboard)/settings/organization/members")({
	component: RouteComponent,
	errorComponent: RouteError,
	beforeLoad: ({ context }) => requireSettingsPage(context, "organizationMembers"),
	loader: async ({ context }) => {
		const membersPromise = context.queryClient.ensureQueryData(getOrgMembersOptions());

		let ssoSettingsPromise;
		if (context.permissions["sso.manage"]) {
			ssoSettingsPromise = context.queryClient.ensureQueryData(getSsoSettingsOptions());
		}

		await Promise.all([membersPromise, ssoSettingsPromise]);
	},
	staticData: {
		breadcrumb: () => [{ label: "Settings", href: "/settings" }, { label: "Members" }],
	},
	head: () => ({
		meta: [
			{ title: "Zerobyte - Members" },
			{ name: "description", content: "Manage organization members, roles and invitations." },
		],
	}),
});

function RouteComponent() {
	return <OrganizationMembersSettingsPage />;
}
