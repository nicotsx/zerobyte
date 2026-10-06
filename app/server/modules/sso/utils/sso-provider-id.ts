import { isInstanceSocialProvider } from "~/lib/instance-social-providers";
import { getInstanceSsoConfig } from "~/server/lib/auth/social-providers";
import { db } from "~/server/db/db";

const RESERVED_SSO_PROVIDER_IDS = new Set(["credential"]);

function normalizeSsoProviderId(providerId: string): string {
	return providerId.trim().toLowerCase();
}

export function isReservedSsoProviderId(providerId: string): boolean {
	const normalized = normalizeSsoProviderId(providerId);

	return (
		RESERVED_SSO_PROVIDER_IDS.has(normalized) ||
		(isInstanceSocialProvider(normalized) && getInstanceSsoConfig(normalized).enabled)
	);
}

export async function isReservedSsoProviderIdForRegistration(providerId: string): Promise<boolean> {
	if (isReservedSsoProviderId(providerId)) {
		return true;
	}

	const normalized = normalizeSsoProviderId(providerId);

	if (!isInstanceSocialProvider(normalized)) {
		return false;
	}

	// Accounts for an existing organization provider belong to its legacy lifecycle.
	const organizationProvider = await db.query.ssoProvider.findFirst({
		where: { providerId: normalized },
		columns: { id: true },
	});

	if (organizationProvider) {
		return false;
	}

	const retainedInstanceAccount = await db.query.account.findFirst({
		where: { providerId: normalized },
		columns: { id: true },
	});

	return retainedInstanceAccount !== undefined;
}
