import type { AuthContext, BetterAuthOptions, GenericEndpointContext } from "better-auth";
import { APIError } from "better-auth/api";
import { ssoLinkOutcomeSchema, type SsoLinkOutcome } from "~/lib/sso-link-outcome";
import {
	getSsoAccountLink,
	SSO_ACCOUNT_LINK_RETURN_PATH,
	SSO_LINK_CONFIRMATION_REQUIRED,
	stageSsoAccountLink,
} from "./sso-account-link";
import { extractProviderIdFromContext } from "./utils/sso-context";

type ValidateUserInfo = NonNullable<NonNullable<BetterAuthOptions["user"]>["validateUserInfo"]>;

const stageVerifiedIdentity: ValidateUserInfo = async ({ user, source }, ctx) => {
	if (source.method !== "sso-oidc") return;

	const link = await getSsoAccountLink();
	if (!link) return;
	if (source.sso?.providerId !== link.providerId || extractProviderIdFromContext(ctx) !== link.providerId) {
		return { error: "SSO_LINK_UNAVAILABLE" };
	}

	const token = await ctx.getSignedCookie(ctx.context.authCookies.sessionToken.name, ctx.context.secret);
	const accountId = source.sso.profile?.sub;
	if (!token || typeof accountId !== "string" || !accountId || typeof user.email !== "string" || !user.email) {
		return { error: "SSO_LINK_UNAVAILABLE" };
	}

	if (user.emailVerified !== true) return { error: "EMAIL_NOT_VERIFIED" };

	return { error: stageSsoAccountLink({ link, accountId, providerEmail: user.email }, token) };
};

export function prepareSsoAccountLinkCallback(
	ctx: GenericEndpointContext,
): Pick<AuthContext, "options" | "internalAdapter"> | undefined {
	if (ctx.path !== "/sso/callback/:providerId") return;

	const { internalAdapter, options } = ctx.context;

	return {
		options: { ...options, user: { ...options.user, validateUserInfo: stageVerifiedIdentity } },
		internalAdapter: {
			...internalAdapter,
			// Better Auth's user creation reads adapter-level options rather than callback options.
			async createUser(user, source) {
				if (source) {
					const result = await stageVerifiedIdentity(
						{ user, source: { ...source, action: "create-user" } },
						ctx,
					);
					if (result) throw new APIError("FORBIDDEN", { code: result.error });
				}

				return internalAdapter.createUser(user, source);
			},
		},
	};
}

export function normalizeSsoLinkRedirect(location: string | null) {
	if (!location?.startsWith(`${SSO_ACCOUNT_LINK_RETURN_PATH}&`)) return null;

	const query = new URL(location, "http://localhost").searchParams;
	const linkId = query.get("ssoLinkId");
	const confirmation = ssoLinkOutcomeSchema.safeParse({ kind: "confirm", linkId });
	if (!confirmation.success && query.get("ssoLink") !== "failed") return null;

	let code = query.get("error") ?? undefined;
	const description = query.get("error_description") ?? undefined;

	// Better Auth can reject an unverified email before calling validateUserInfo if a local account matches.
	if (confirmation.success && code === "account not linked") code = "EMAIL_NOT_VERIFIED";

	let outcome: SsoLinkOutcome = { kind: "failed", code, description };
	if (confirmation.success && code === SSO_LINK_CONFIRMATION_REQUIRED) outcome = confirmation.data;

	const search = new URLSearchParams({ ssoLink: JSON.stringify(outcome) });

	return `${SSO_ACCOUNT_LINK_RETURN_PATH}&${search}`;
}
