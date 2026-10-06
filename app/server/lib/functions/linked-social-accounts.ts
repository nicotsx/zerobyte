import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import { auth } from "~/server/lib/auth";
import { enabledSocialProviders } from "~/server/lib/auth/social-providers";

export const getLinkedSocialAccounts = createServerFn({ method: "GET" }).handler(async () => {
	const providers = enabledSocialProviders();
	if (!providers.length) return [];

	const accounts = await auth.api.listUserAccounts({ headers: getRequestHeaders() });

	return providers.map((provider) => ({
		provider,
		linked: accounts.some((account) => account.providerId === provider),
	}));
});
