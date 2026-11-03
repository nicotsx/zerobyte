import {
	betterAuth,
	type AuthContext,
	type BetterAuthOptions,
	type MiddlewareContext,
	type MiddlewareOptions,
} from "better-auth";
import { APIError } from "better-auth/api";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { admin, twoFactor, username, organization, testUtils } from "better-auth/plugins";
import { apiKey } from "@better-auth/api-key";
import { passkey } from "@better-auth/passkey";
import { createAuthMiddleware } from "better-auth/api";
import { config } from "../core/config";
import { db } from "../db/db";
import * as schema from "../db/schema";
import { cryptoUtils } from "../utils/crypto";
import { authService } from "../modules/auth/auth.service";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import { isValidUsername, normalizeUsername } from "~/lib/username";
import { ensureOnlyOneUser } from "./auth/middlewares/only-one-user";
import { convertLegacyUserOnFirstLogin } from "./auth/middlewares/convert-legacy-user";
import { enforcePasswordLoginPolicy } from "./auth/middlewares/password-login-policy";
import { ensureDefaultOrg } from "./auth/helpers/create-default-org";
import { ssoIntegration } from "../modules/sso/sso.integration";
import { authBaseURL } from "./auth/request-base-url";
import { getPasskeyOrigins } from "./auth/base-url";
import {
	enforceInstanceSocialLinking,
	instanceSocialProviders,
	recordLinkedSocialEmail,
	validateInstanceSocialUserInfo,
} from "./auth/instance-sso";

export type AuthMiddlewareContext = MiddlewareContext<MiddlewareOptions, AuthContext<BetterAuthOptions>>;

export const auth = betterAuth({
	secret: await cryptoUtils.deriveSecret("better-auth"),
	baseURL: authBaseURL,
	trustedOrigins: config.trustedOrigins,
	disabledPaths: ["/sso/update-provider", "/unlink-account"],
	rateLimit: {
		enabled: !config.flags.disableRateLimiting,
	},
	advanced: {
		cookiePrefix: "zerobyte",
		useSecureCookies: config.isSecure,
		trustedProxyHeaders: config.trustProxy,
		ipAddress: {
			disableIpTracking: config.flags.disableRateLimiting,
		},
	},
	onAPIError: {
		throw: true,
		errorURL: `${config.baseUrl}/api/v1/auth/login-error`,
	},
	hooks: {
		before: createAuthMiddleware(async (ctx) => {
			if (config.sharedInstance.enabled && (ctx.path.startsWith("/sso/") || ctx.path === "/sign-in/sso")) {
				throw new APIError("FORBIDDEN", {
					message: "Organization identity providers are disabled on shared instances.",
				});
			}

			await enforceInstanceSocialLinking(ctx);
			const ssoContext = await ssoIntegration.beforeAuthRequest(ctx);

			await ensureOnlyOneUser(ctx);
			await enforcePasswordLoginPolicy(ctx);
			await convertLegacyUserOnFirstLogin(ctx);

			return ssoContext;
		}),
	},
	database: drizzleAdapter(db, {
		provider: "sqlite",
		schema,
	}),
	databaseHooks: {
		account: {
			create: {
				after: recordLinkedSocialEmail,
				before: ssoIntegration.onAccountCreate,
			},
			update: {
				before: ssoIntegration.rejectAccountLinkWrite,
			},
		},
		user: {
			update: {
				before: ssoIntegration.rejectAccountLinkWrite,
			},
			delete: {
				before: async (user) => {
					await authService.cleanupUserOrganizations(user.id);
				},
			},
			create: {
				before: async (user, ctx) => {
					await ssoIntegration.onUserCreate(user, ctx);

					const anyUser = await db.query.usersTable.findFirst();
					const isFirstUser = !anyUser;

					if (isFirstUser) {
						user.role = "admin";
					}

					if (!user.username) {
						user.username = Bun.randomUUIDv7();
					}

					return { data: user };
				},
				after: ssoIntegration.onUserCreated,
			},
		},
		session: {
			create: {
				before: async (session, ctx) => {
					const membership =
						(await ssoIntegration.resolveSessionMembership(session.userId, ctx)) ??
						(await ensureDefaultOrg(session.userId));

					return { data: { ...session, activeOrganizationId: membership.organizationId } };
				},
			},
		},
	},
	emailAndPassword: {
		enabled: true,
	},
	socialProviders: instanceSocialProviders(),
	account: {
		accountLinking: {
			enabled: true,
			requireLocalEmailVerified: false,
			trustedProviders: ssoIntegration.resolveTrustedProviders,
		},
	},
	user: {
		modelName: "usersTable",
		validateUserInfo:
			config.googleSso.enabled || config.githubSso.enabled ? validateInstanceSocialUserInfo : undefined,
		additionalFields: {
			username: {
				type: "string",
				returned: true,
				required: true,
			},
			hasDownloadedResticPassword: {
				type: "boolean",
				returned: true,
			},
			dateFormat: {
				type: "string",
				returned: true,
			},
			timeFormat: {
				type: "string",
				returned: true,
			},
		},
	},
	session: {
		modelName: "sessionsTable",
		additionalFields: {
			authSource: {
				type: "string",
				returned: true,
				input: false,
				defaultValue: "browser-session",
			},
		},
	},
	plugins: [
		username({
			usernameValidator: isValidUsername,
			usernameNormalization: normalizeUsername,
		}),
		admin({
			defaultRole: "user",
		}),
		organization({
			allowUserToCreateOrganization: false,
			organizationHooks: {
				beforeAcceptInvitation: ssoIntegration.beforeAcceptInvitation,
			},
		}),
		ssoIntegration.plugin,
		twoFactor({
			backupCodeOptions: {
				storeBackupCodes: "encrypted",
				amount: 5,
			},
		}),
		passkey({
			rpID: new URL(config.baseUrl).hostname,
			rpName: "Zerobyte",
			origin: getPasskeyOrigins(config.trustedOrigins),
			authenticatorSelection: {
				userVerification: "required",
				residentKey: "required",
			},
			authentication: {
				afterVerification: async ({ verification }) => {
					if (verification.authenticationInfo.userVerified) {
						return;
					}

					throw new APIError("UNAUTHORIZED", {
						message:
							"Your passkey was accepted, but it did not confirm your identity with a PIN, biometrics, or screen lock. Please use a verified passkey or sign in with your password.",
					});
				},
			},
		}),
		apiKey({
			defaultPrefix: "zb_",
			enableMetadata: true,
		}),
		tanstackStartCookies(),
		...(process.env.NODE_ENV === "test" ? [testUtils()] : []),
	],
});
