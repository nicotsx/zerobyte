import type { Context } from "hono";
import { csrf } from "hono/csrf";
import { createMiddleware } from "hono/factory";
import { getOrigin } from "better-auth";
import { auth } from "~/server/lib/auth";
import { config } from "~/server/core/config";
import { db } from "~/server/db/db";
import { getPermission, hasFeature, withContext } from "~/server/core/request-context";
import { getApiKeyOrganizationId } from "../api-keys/api-keys.service";
import type { AuthSource, Permission, RuntimeFeature } from "~/lib/permission-policy";
import { getSessionAuthSource, invalidateAuthSession, isSessionAuthSourceAllowed } from "./helpers";
import { isAuthorizationGrantCurrent, type AuthorizationGrant } from "./authorization-grant";

const API_KEY_HEADER = "x-api-key";

export async function isTrustedSessionOrigin(origin: string) {
	const authContext = {
		...(await auth.$context),
		trustedOrigins: config.trustedOrigins.map((pattern) => {
			// URL parsing treats '?' wildcards as query delimiters.
			if (pattern.includes("?")) return pattern;

			return getOrigin(pattern) ?? pattern;
		}),
	};

	return authContext.isTrustedOrigin(origin, { allowRelativePaths: false });
}

const sessionCsrf = csrf({ origin: isTrustedSessionOrigin });

type AuthenticatedUser = {
	id: string;
	email: string;
	username: string;
	hasDownloadedResticPassword: boolean;
	role?: string | null | undefined;
	banned?: boolean | null | undefined;
};

declare module "hono" {
	interface ContextVariableMap {
		user: AuthenticatedUser;
		organizationId: string;
		membership: { role: string };
		authSource: AuthSource;
		authorizationGrant: AuthorizationGrant;
	}
}

export const conditionalRequireAuth = (shouldRequireAuth: boolean) =>
	createMiddleware(async (c, next) => {
		if (shouldRequireAuth) {
			return requireAuth(c, next);
		}

		await next();
	});

/**
 * Middleware to require authentication
 * Verifies the session cookie and attaches user to context
 */
export const requireAuth = createMiddleware(async (c, next) => {
	const apiKeyValue = c.req.header(API_KEY_HEADER);
	let authSource: AuthSource = apiKeyValue ? "api-key" : "browser-session";
	let user: AuthenticatedUser | undefined;
	let activeOrganizationId: string | null | undefined;
	let credential:
		| Pick<Extract<AuthorizationGrant, { kind: "api-key" }>, "kind" | "apiKeyId">
		| Pick<Extract<AuthorizationGrant, { kind: "session" }>, "kind" | "token" | "authSource">
		| undefined;

	if (apiKeyValue && !c.req.path.startsWith("/api/v1")) {
		return c.json<unknown>({ message: "API key authentication is only supported for API v1 routes" }, 401);
	}

	if (apiKeyValue) {
		const verification = await auth.api.verifyApiKey({ body: { key: apiKeyValue } });
		const apiKey = verification?.valid ? verification.key : null;

		if (!apiKey) {
			return c.json<unknown>({ message: "Invalid or expired session" }, 401);
		}

		user = await db.query.usersTable.findFirst({ where: { id: apiKey.referenceId } });
		activeOrganizationId = await getApiKeyOrganizationId(apiKey.id);
		credential = { kind: "api-key", apiKeyId: apiKey.id };
	} else {
		const sess = await auth.api.getSession({ headers: c.req.raw.headers });

		if (sess) {
			if (!isSessionAuthSourceAllowed(sess.session.authSource)) {
				await invalidateAuthSession(sess.session.token, c);

				return c.json<unknown>({ message: "Invalid or expired session" }, 401);
			}

			user = sess.user;
			activeOrganizationId = sess.session.activeOrganizationId;
			authSource = getSessionAuthSource(sess.session.authSource);
			credential = { kind: "session", token: sess.session.token, authSource };
		}
	}

	if (!user || !credential) {
		return c.json<unknown>({ message: "Invalid or expired session" }, 401);
	}

	if (authSource === "api-key" && user.banned) {
		return c.json<unknown>({ message: "Invalid or expired session" }, 401);
	}

	if (!activeOrganizationId) {
		return c.json<unknown>({ message: "Invalid or expired session" }, 401);
	}

	const membership = await db.query.member.findFirst({
		where: {
			AND: [{ userId: user.id }, { organizationId: activeOrganizationId }],
		},
	});

	if (!membership) {
		return c.json({ message: "Invalid organization context" }, 403);
	}

	c.set("user", user);
	c.set("organizationId", activeOrganizationId);
	c.set("membership", membership);
	c.set("authSource", authSource);
	c.set("authorizationGrant", { ...credential, userId: user.id, organizationId: activeOrganizationId });

	await withContext(
		{
			organizationId: activeOrganizationId,
			userId: user.id,
			instanceRole: user.role,
			orgRole: membership.role,
			authSource,
		},
		async () => {
			if (credential.kind === "session") {
				await sessionCsrf(c, next);
				return;
			}

			await next();
		},
	);
});

export const isRequestAuthorizationCurrent = (c: Context) => isAuthorizationGrantCurrent(c.get("authorizationGrant"));

export const requireBrowserSession = createMiddleware(async (c, next) => {
	if (c.get("authSource") !== "browser-session") {
		return c.json({ message: "Browser session required" }, 401);
	}

	await next();
});

export const requireUserSession = createMiddleware(async (c, next) => {
	if (c.get("authSource") === "api-key") {
		return c.json({ message: "Browser session required" }, 401);
	}

	await next();
});

export const requireRuntimeFeature = (feature: RuntimeFeature) =>
	createMiddleware(async (c, next) => {
		if (!hasFeature(feature)) {
			return c.json({ message: "Not available in desktop mode" }, 403);
		}

		await next();
	});

export const requirePermission = (permission: Permission) =>
	createMiddleware(async (c, next) => {
		const result = getPermission(permission);

		if (result.allowed) {
			await next();
			return;
		}

		if (result.reason === "runtime") {
			return c.json({ message: "Not available in desktop mode" }, 403);
		}

		if (result.reason === "authSource") {
			return c.json({ message: "Browser session required" }, 401);
		}

		return c.json({ message: "Forbidden" }, 403);
	});

/**
 * Middleware to require organization owner or admin role
 * Verifies the user has the required role in the current organization
 */
export const requireOrgAdmin = createMiddleware(async (c, next) => {
	const { role } = c.get("membership");

	if (role !== "owner" && role !== "admin") {
		return c.json({ message: "Forbidden" }, 403);
	}

	await next();
});

export const requireAdmin = createMiddleware(async (c, next) => {
	if (c.get("authSource") !== "browser-session") {
		return c.json({ message: "Browser session required" }, 401);
	}

	const user = c.get("user");

	if (!user || user.role !== "admin") {
		return c.json({ message: "Forbidden" }, 403);
	}

	await next();
});
