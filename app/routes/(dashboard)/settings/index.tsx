import { createFileRoute, redirect } from "@tanstack/react-router";
import { z } from "zod";
import { createSettingsAccess, resolveLegacySettingsPage } from "~/client/modules/settings/settings-navigation";
import { ssoLinkOutcomeSchema } from "~/lib/sso-link-outcome";

export const Route = createFileRoute("/(dashboard)/settings/")({
	validateSearch: z.object({
		scope: z.enum(["personal", "organization", "instance"]).optional().catch(undefined),
		tab: z.enum(["account", "organization"]).optional().catch(undefined),
		ssoLink: ssoLinkOutcomeSchema.optional().catch(undefined),
	}),
	beforeLoad: ({ context, search, location }) => {
		if (search.ssoLink) {
			throw redirect({ to: "/settings/security", search: { ssoLink: search.ssoLink }, replace: true });
		}

		const access = createSettingsAccess(context);
		const page = resolveLegacySettingsPage({ scope: search.scope, tab: search.tab, hash: location.hash }, access);

		throw redirect({ to: page.to, replace: true });
	},
});
