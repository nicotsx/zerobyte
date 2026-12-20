import type { BetterAuthOptions } from "better-auth";
import {
	INSTANCE_SOCIAL_PROVIDERS,
	isInstanceSocialProvider,
	type InstanceSocialProvider,
} from "~/lib/instance-social-providers";
import { config } from "~/server/core/config";
import { db } from "~/server/db/db";
import { systemService } from "~/server/modules/system/system.service";

type ValidateUserInfo = NonNullable<NonNullable<BetterAuthOptions["user"]>["validateUserInfo"]>;

export function getInstanceSsoConfig(provider: InstanceSocialProvider) {
	return provider === "google" ? config.googleSso : config.githubSso;
}

export function enabledSocialProviders() {
	if (config.runtime !== "server") return [];

	return INSTANCE_SOCIAL_PROVIDERS.filter((provider) => getInstanceSsoConfig(provider).enabled);
}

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

export const validateInstanceSocialUserInfo: ValidateUserInfo = async ({ user, source }) => {
	if (source.method !== "oauth" || !source.oauth || !isInstanceSocialProvider(source.oauth.providerId)) {
		return;
	}

	const providerConfig = getInstanceSsoConfig(source.oauth.providerId);

	if (!providerConfig.enabled) {
		return { error: "SSO_LOGIN_FAILED" };
	}

	if (!user.emailVerified) {
		return { error: "EMAIL_NOT_VERIFIED" };
	}

	if (source.action === "link-account") {
		return { error: "ACCOUNT_LINK_REQUIRED" };
	}

	if (source.action !== "create-user") return;

	if (!providerConfig.allowSignup || !(await systemService.canRegisterPublicUser())) {
		return { error: "REGISTRATION_DISABLED" };
	}
};
