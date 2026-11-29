import { createFileRoute } from "@tanstack/react-router";
import { listAgentsOptions } from "~/client/api-client/@tanstack/react-query.gen";
import { RouteError } from "~/client/components/route-error";
import { OrganizationMachinesSettingsPage } from "~/client/modules/settings/routes/organization-machines";
import { requireSettingsPage } from "~/client/modules/settings/settings-navigation";

export const Route = createFileRoute("/(dashboard)/settings/organization/machines/")({
	component: RouteComponent,
	errorComponent: RouteError,
	beforeLoad: ({ context }) => requireSettingsPage(context, "organizationMachines"),
	loader: async ({ context }) => {
		if (!context.activeOrganizationId) return;

		await context.queryClient.prefetchQuery(
			listAgentsOptions({ query: { expectedOrganizationId: context.activeOrganizationId } }),
		);
	},
	staticData: {
		breadcrumb: () => [{ label: "Settings", href: "/settings" }, { label: "Machines" }],
	},
	head: () => ({
		meta: [
			{ title: "Zerobyte - Machines" },
			{ name: "description", content: "Machines that run backups for this organization." },
		],
	}),
});

function RouteComponent() {
	return <OrganizationMachinesSettingsPage />;
}
