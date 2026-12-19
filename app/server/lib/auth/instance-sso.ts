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
	return { google: config.googleSso }[provider];
}

export async function assertInstanceSsoConfiguration() {
	for (const provider of INSTANCE_SOCIAL_PROVIDERS) {
		if (
			getInstanceSsoConfig(provider).enabled &&
			(await db.query.ssoProvider.findFirst({ where: { providerId: provider } }))
		) {
			throw new Error(
				`Cannot enable ${provider.toUpperCase()}_SSO_ENABLED: an organization SSO provider already uses the ID ${provider}. Register it with a different provider ID before enabling instance-wide sign-in.`,
			);
		}
	}
}

export async function getRecoveryPasswordProviders(userId: string): Promise<InstanceSocialProvider[]> {
	if (
		config.runtime !== "server" ||
		!INSTANCE_SOCIAL_PROVIDERS.some((provider) => getInstanceSsoConfig(provider).enabled)
	) {
		return [];
	}

	const accounts = await db.query.account.findMany({
		where: { userId },
		columns: { providerId: true, password: true },
	});

	if (accounts.some((account) => account.providerId === "credential" && account.password)) return [];

	return INSTANCE_SOCIAL_PROVIDERS.filter(
		(provider) =>
			getInstanceSsoConfig(provider).enabled && accounts.some((account) => account.providerId === provider),
	);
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
