import { updateSsoProviderBody } from "~/lib/sso-configuration";
import { checkSsoProviderDiscovery, getSsoProviderDetails, updateSsoProvider } from "./sso-configuration";
import { Hono } from "hono";
import { validator } from "hono-openapi";
import {
	type PublicSsoProvidersDto,
	getSsoProviderDetailsDto,
	checkSsoProviderDiscoveryDto,
	updateSsoProviderDto,
	type SsoSettingsDto,
	type UserSsoInvitationsDto,
	deleteSsoInvitationDto,
	deleteSsoProviderDto,
	getPublicSsoProvidersDto,
	getSsoSettingsDto,
	getUserSsoInvitationsDto,
	getSsoAccountLinkProvidersDto,
	startSsoAccountLinkBody,
	startSsoAccountLinkDto,
	startInvitationSsoVerificationBody,
	startInvitationSsoVerificationDto,
} from "./sso.dto";
import { SSO_ACCOUNT_LINK_RETURN_PATH, startSsoAccountLink } from "./sso-account-link";
import { SSO_INVITATION_INTENT_COOKIE, ssoService } from "./sso.service";
import { requireAuth, requireBrowserSession, requirePermission, requireRuntimeFeature } from "../auth/auth.middleware";
import { auth } from "~/server/lib/auth";
import { mapAuthErrorToCode } from "./sso.errors";
import { config } from "~/server/core/config";
import { setCookie } from "hono/cookie";
import { normalizeEmail } from "./utils/sso-context";
import { serverHasRuntimeFeature } from "~/server/lib/permission-service";

export const ssoController = new Hono()
	.get("/sso-providers", getPublicSsoProvidersDto, async (c) => {
		if (!serverHasRuntimeFeature("ssoManagement")) {
			return c.json<PublicSsoProvidersDto>({ providers: [] });
		}

		const providers = await ssoService.getPublicSsoProviders();
		return c.json<PublicSsoProvidersDto>(providers);
	})
	.get("/sso-settings", requireAuth, requirePermission("sso.manage"), getSsoSettingsDto, async (c) => {
		const headers = c.req.raw.headers;
		const activeOrganizationId = c.get("organizationId");

		if (!activeOrganizationId) {
			return c.json<SsoSettingsDto>({ providers: [], invitations: [] });
		}

		const [providersData, invitationsData] = await Promise.all([
			auth.api.listSSOProviders({ headers, query: { organizationId: activeOrganizationId } }),
			auth.api.listInvitations({ headers, query: { organizationId: activeOrganizationId } }),
		]);

		return c.json<SsoSettingsDto>({
			providers: providersData.providers
				.map((provider) => ({
					providerId: provider.providerId,
					type: provider.type,
					issuer: provider.issuer,
					domain: provider.domain,
					organizationId: provider.organizationId,
				}))
				.filter((p) => p.organizationId === activeOrganizationId),
			invitations: invitationsData.map((invitation) => ({
				id: invitation.id,
				email: invitation.email,
				role: invitation.role,
				status: invitation.status,
				expiresAt: invitation.expiresAt.toISOString(),
			})),
		});
	})
	.get(
		"/sso-account-links",
		requireAuth,
		requireRuntimeFeature("ssoManagement"),
		requireBrowserSession,
		getSsoAccountLinkProvidersDto,
		async (c) => {
			const providers = await ssoService.listAccountLinkProviders(c.get("user").id, c.get("organizationId"));

			return c.json(providers);
		},
	)
	.post(
		"/sso-account-links",
		requireAuth,
		requireRuntimeFeature("ssoManagement"),
		requireBrowserSession,
		startSsoAccountLinkDto,
		validator("json", startSsoAccountLinkBody),
		async (c) => {
			const headers = c.req.raw.headers;
			const session = await auth.api.getSession({ headers, query: { disableCookieCache: true } });
			if (!session || session.session.impersonatedBy || session.user.id !== c.get("user").id) {
				return c.json({ message: "Sign in to your account to link SSO" }, 401);
			}

			const organizationId = c.get("organizationId");
			const { providerId } = c.req.valid("json");

			const email = normalizeEmail(session.user.email);
			const response = await startSsoAccountLink(
				{ userId: session.user.id, sessionId: session.session.id, email, organizationId, providerId },
				() =>
					auth.api.signInSSO({
						request: c.req.raw,
						headers,
						asResponse: true,
						body: {
							providerId,
							providerType: "oidc",
							loginHint: email,
							callbackURL: SSO_ACCOUNT_LINK_RETURN_PATH,
							errorCallbackURL: `${SSO_ACCOUNT_LINK_RETURN_PATH}&ssoLink=failed`,
						},
					}),
			);

			return response ?? c.json({ message: "This SSO provider is unavailable or already linked" }, 400);
		},
	)

	.get(
		"/sso-invitations",
		requireAuth,
		requireRuntimeFeature("ssoManagement"),
		requireBrowserSession,
		getUserSsoInvitationsDto,
		async (c) => {
			const user = c.get("user");
			const invitations = await ssoService.listPendingInvitationsForUser(user.email);

			return c.json<UserSsoInvitationsDto>(invitations);
		},
	)
	.post(
		"/sso-invitations/:invitationId/verify",
		requireAuth,
		requireRuntimeFeature("ssoManagement"),
		requireBrowserSession,
		startInvitationSsoVerificationDto,
		validator("json", startInvitationSsoVerificationBody),
		async (c) => {
			const user = c.get("user");
			const invitationId = c.req.param("invitationId");
			const { providerId } = c.req.valid("json");

			const invitation = await ssoService.getPendingInvitationById(invitationId);
			if (!invitation || normalizeEmail(invitation.email) !== normalizeEmail(user.email)) {
				return c.json({ message: "Invitation not found" }, 404);
			}

			const provider = await ssoService.getSsoProviderForOrganization(providerId, invitation.organizationId);
			if (!provider) {
				return c.json({ message: "Provider not found for invitation organization" }, 400);
			}

			const token = await ssoService.createInvitationSsoIntent({
				userId: user.id,
				invitationId: invitation.id,
				providerId,
				organizationId: invitation.organizationId,
				email: user.email,
			});

			setCookie(c, SSO_INVITATION_INTENT_COOKIE, token, {
				httpOnly: true,
				sameSite: "Lax",
				secure: config.isSecure,
				path: "/api/auth",
				maxAge: 10 * 60,
			});

			return c.json({ success: true });
		},
	)
	.get("/sso-providers/:providerId", requireAuth, requirePermission("sso.manage"), getSsoProviderDetailsDto, (c) => {
		const details = getSsoProviderDetails(c.req.param("providerId"), c.get("organizationId"), c.req.raw);

		c.header("Cache-Control", "no-store");
		return c.json(details);
	})
	.get(
		"/sso-providers/:providerId/discovery",
		requireAuth,
		requirePermission("sso.manage"),
		checkSsoProviderDiscoveryDto,
		async (c) => {
			const context = await auth.$context;
			const result = await checkSsoProviderDiscovery(c.req.param("providerId"), c.get("organizationId"), (url) =>
				context.isTrustedOrigin(url),
			);

			c.header("Cache-Control", "no-store");
			return c.json(result);
		},
	)
	.patch(
		"/sso-providers/:providerId",
		requireAuth,
		requirePermission("sso.manage"),
		updateSsoProviderDto,
		validator("json", updateSsoProviderBody),
		async (c) => {
			const context = await auth.$context;
			await updateSsoProvider(c.req.param("providerId"), c.get("organizationId"), c.req.valid("json"), (url) =>
				context.isTrustedOrigin(url),
			);

			return c.json({ success: true });
		},
	)
	.delete(
		"/sso-providers/:providerId",
		requireAuth,
		requirePermission("sso.manage"),
		deleteSsoProviderDto,
		async (c) => {
			const providerId = c.req.param("providerId");
			const organizationId = c.get("organizationId");

			const deleted = await ssoService.deleteSsoProvider(providerId, organizationId);

			if (!deleted) {
				return c.json({ message: "Provider not found" }, 404);
			}

			return c.json({ success: true });
		},
	)
	.delete(
		"/sso-invitations/:invitationId",
		requireAuth,
		requirePermission("sso.manage"),
		deleteSsoInvitationDto,
		async (c) => {
			const invitationId = c.req.param("invitationId");
			const organizationId = c.get("organizationId");

			const invitation = await ssoService.getSsoInvitationById(invitationId);
			if (!invitation || invitation.organizationId !== organizationId) {
				return c.json({ message: "Invitation not found" }, 404);
			}

			await ssoService.deleteSsoInvitation(invitationId);

			return c.json({ success: true });
		},
	)
	.get("/login-error", async (c) => {
		const errorCode = mapAuthErrorToCode(c.req.query("error"));
		c.header("Cache-Control", "no-store");
		return c.redirect(`${config.baseUrl}/login?error=${errorCode}`, 303);
	});
