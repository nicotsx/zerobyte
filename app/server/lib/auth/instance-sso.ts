import { enabledSocialProviders, getInstanceSsoConfig } from "./social-providers";
import type { BetterAuthOptions } from "better-auth";
import { addOAuthServerContext, APIError, getAuthoritativeSessionFromCtx, getOAuthState } from "better-auth/api";
import type { AuthMiddlewareContext } from "~/server/lib/auth";
import { eq } from "drizzle-orm";
import { isInstanceSocialProvider, type InstanceSocialProvider } from "~/lib/instance-social-providers";
import { config } from "~/server/core/config";
import { db } from "~/server/db/db";
import { usersTable } from "~/server/db/schema";
import { systemService } from "~/server/modules/system/system.service";

type ValidateUserInfo = NonNullable<NonNullable<BetterAuthOptions["user"]>["validateUserInfo"]>;

export function instanceSocialProviders() {
	const providers: NonNullable<BetterAuthOptions["socialProviders"]> = {};
	for (const provider of enabledSocialProviders()) {
		const { clientId, clientSecret } = getInstanceSsoConfig(provider);
		providers[provider] = {
			clientId,
			clientSecret,
			redirectURI: `${config.baseUrl}/api/auth/callback/${provider}`,
			requireEmailVerification: true,
		};
	}

	return providers;
}

export async function assertInstanceSsoConfiguration() {
	for (const provider of enabledSocialProviders()) {
		if (await db.query.ssoProvider.findFirst({ where: { providerId: provider } })) {
			throw new Error(
				`Cannot enable ${provider.toUpperCase()}_SSO_ENABLED: an organization SSO provider already uses the ID ${provider}. Register it with a different provider ID before enabling instance-wide sign-in.`,
			);
		}
	}
}

export async function getRecoveryPasswordProviders(userId: string): Promise<InstanceSocialProvider[]> {
	const providers = enabledSocialProviders();
	if (!providers.length) return [];

	const accounts = await db.query.account.findMany({
		where: { userId },
		columns: { providerId: true, password: true },
	});

	if (accounts.some((account) => account.providerId === "credential" && account.password)) return [];

	return providers.filter((provider) => accounts.some((account) => account.providerId === provider));
}

export async function enforceInstanceSocialLinking(ctx: AuthMiddlewareContext) {
	if (ctx.path !== "/link-social") return;

	const provider = ctx.body?.provider;

	if (config.runtime !== "server" || !isInstanceSocialProvider(provider) || !getInstanceSsoConfig(provider).enabled) {
		throw new APIError("FORBIDDEN", { message: "This sign-in provider is disabled by your instance." });
	}

	if (ctx.body?.idToken) {
		throw new APIError("BAD_REQUEST", { message: "Link your account through the provider's sign-in page." });
	}

	const session = await getAuthoritativeSessionFromCtx<{ banned?: boolean | null }>(ctx);

	if (!session || session.user.banned) {
		throw new APIError("UNAUTHORIZED", { message: "Sign in before linking an account." });
	}

	await addOAuthServerContext({ instanceSocialLinkSessionId: session.session.id });
}

export async function recordLinkedSocialEmail(account: { providerId: string; userId: string }) {
	if (
		config.runtime !== "server" ||
		!isInstanceSocialProvider(account.providerId) ||
		!getInstanceSsoConfig(account.providerId).enabled
	)
		return;

	const state = await getOAuthState();

	if (state?.link?.userId === account.userId) {
		await db.update(usersTable).set({ emailVerified: true }).where(eq(usersTable.id, account.userId));
	}
}

export const validateInstanceSocialUserInfo: ValidateUserInfo = async ({ user, source }, ctx) => {
	if (source.method !== "oauth" || !source.oauth || !isInstanceSocialProvider(source.oauth.providerId)) {
		return;
	}

	const providerConfig = getInstanceSsoConfig(source.oauth.providerId);

	if (config.runtime !== "server" || !providerConfig.enabled) {
		return { error: "SSO_LOGIN_FAILED" };
	}

	if (!user.emailVerified) {
		return { error: "EMAIL_NOT_VERIFIED" };
	}

	if (source.action === "link-account") {
		const state = await getOAuthState();
		const session = await getAuthoritativeSessionFromCtx<{ banned?: boolean | null }>(ctx);

		if (
			!state?.link ||
			state.link.userId !== user.id ||
			!session ||
			session.user.id !== user.id ||
			state.serverContext?.instanceSocialLinkSessionId !== session.session.id ||
			session.user.banned
		) {
			return { error: "ACCOUNT_LINK_REQUIRED" };
		}
	}

	if (source.action !== "create-user") return;

	if (!providerConfig.allowSignup || !(await systemService.canRegisterPublicUser())) {
		return { error: "REGISTRATION_DISABLED" };
	}
};
