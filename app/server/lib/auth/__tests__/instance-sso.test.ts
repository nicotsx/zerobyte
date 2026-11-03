import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { eq } from "drizzle-orm";
import { config } from "~/server/core/config";
import { db } from "~/server/db/db";
import {
	account,
	member,
	organization,
	sessionsTable,
	ssoProvider,
	usersTable,
	verification,
} from "~/server/db/schema";
import { createUser } from "~/test/helpers/user-org";
import { http, HttpResponse, server as network } from "~/test/msw/server";
import { getInstanceSsoConfig } from "../social-providers";
import { assertInstanceSsoConfiguration, getRecoveryPasswordProviders } from "../instance-sso";
import { decryptConfigTransferPayload } from "~/server/modules/system/config-transfer/envelope";
import { parseConfigTransferPayload } from "~/server/modules/system/config-transfer/payload";
import { cryptoUtils } from "~/server/utils/crypto";
import { systemService } from "~/server/modules/system/system.service";

config.googleSso = {
	enabled: true,
	allowSignup: true,
	clientId: "test-client.apps.googleusercontent.com",
	clientSecret: "test-client-secret",
};

config.githubSso = {
	enabled: true,
	allowSignup: true,
	clientId: "test-github-client",
	clientSecret: "test-client-secret",
};

network.enable();
afterAll(() => network.disable());

const { auth } = await import("~/server/lib/auth");
const { createApp } = await import("~/server/app");
const app = createApp();
const context = await auth.$context;

describe.each(["google", "github"] as const)("%s instance sign-in", (provider) => {
	const providerConfig = getInstanceSsoConfig(provider);
	const social = context.socialProviders.find((entry) => entry.id === provider)!;

	beforeEach(async () => {
		config.authPolicyOverrides = { passwordLoginDisabled: undefined, registrationEnabled: undefined };
		await systemService.setRegistrationEnabled(true);

		config.googleSso.enabled = false;
		config.githubSso.enabled = false;
		providerConfig.enabled = true;
		providerConfig.allowSignup = true;
		getInstanceSsoConfig(provider === "google" ? "github" : "google").allowSignup = false;

		await db.delete(sessionsTable);
		await db.delete(account);
		await db.delete(member);
		await db.delete(ssoProvider);
		await db.delete(organization);
		await db.delete(usersTable);
		await db.delete(verification);

		await createUser("instance-admin@example.com");
	});

	afterEach(() => {
		config.authPolicyOverrides = { passwordLoginDisabled: undefined, registrationEnabled: undefined };
		vi.restoreAllMocks();
		network.resetHandlers();
	});

	async function signInWithSocial(
		email = "alice@example.com",
		emailVerified = true,
		{ callbackURL = "/volumes", cookie = "" } = {},
	) {
		if (provider === "google") {
			vi.spyOn(social, "validateAuthorizationCode").mockResolvedValue({
				accessToken: "test-access-token",
				scopes: ["openid", "email", "profile"],
			});

			vi.spyOn(social, "getUserInfo").mockResolvedValue({
				user: { name: "Alice", email, emailVerified },
				data: { sub: email, email, email_verified: emailVerified },
			});
		} else {
			network.use(
				http.post("https://github.com/login/oauth/access_token", () =>
					HttpResponse.json({
						access_token: "test-access-token",
						token_type: "bearer",
						scope: "read:user,user:email",
					}),
				),
				http.get("https://api.github.com/user", () =>
					HttpResponse.json({
						id: Array.from(email).reduce((id, character) => id * 31 + character.charCodeAt(0), 0) >>> 0,
						login: "alice",
						name: "Alice",
						email: null,
					}),
				),
				http.get("https://api.github.com/user/emails", () =>
					HttpResponse.json([{ email, primary: true, verified: emailVerified }]),
				),
			);
		}

		const start = await app.request(`${config.baseUrl}/api/auth/sign-in/social`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: config.baseUrl, Cookie: cookie },
			body: JSON.stringify({
				provider,
				callbackURL,
				newUserCallbackURL: "/download-recovery-key",
				errorCallbackURL: "/api/v1/auth/login-error",
			}),
		});

		expect(start.status).toBe(200);
		const { url } = (await start.json()) as { url: string };
		const authorizationUrl = new URL(url);
		expect(authorizationUrl.searchParams.get("redirect_uri")).toBe(
			`${config.baseUrl}/api/auth/callback/${provider}`,
		);

		const callback = new URL(`/api/auth/callback/${provider}`, config.baseUrl);
		callback.searchParams.set("state", authorizationUrl.searchParams.get("state")!);
		callback.searchParams.set("code", "test-code");

		const cookies = new Map(
			cookie
				.split("; ")
				.filter(Boolean)
				.map((value) => [value.split("=")[0], value]),
		);

		for (const value of start.headers.getSetCookie()) {
			const pair = value.split(";")[0]!;
			cookies.set(pair.split("=")[0], pair);
		}

		return app.request(callback.toString(), {
			headers: {
				Cookie: [...cookies.values()].join("; "),
			},
		});
	}

	function browserHeaders(response: Response) {
		return {
			Cookie: response.headers
				.getSetCookie()
				.map((cookie) => cookie.split(";")[0])
				.join("; "),
			Origin: config.baseUrl,
			"Content-Type": "application/json",
		};
	}

	function enrollPassword(headers: Record<string, string>, password = "google-recovery-password") {
		return app.request("/api/v1/system/recovery-password", {
			method: "POST",
			headers,
			body: JSON.stringify({ password }),
		});
	}

	test("social provider signup can enroll a password, download its recovery key, and export encrypted configuration", async () => {
		const headers = browserHeaders(await signInWithSocial());
		const user = (await db.query.usersTable.findFirst({ where: { email: "alice@example.com" } }))!;
		const membership = (await db.query.member.findFirst({
			where: { userId: user.id },
			with: { organization: { with: { secrets: true } } },
		}))!;
		expect(await getRecoveryPasswordProviders(user.id)).toEqual([provider]);
		const password = "google-recovery-password";
		const exportPassphrase = "google-config-export-passphrase";

		expect((await enrollPassword(headers, "short")).status).toBe(400);
		expect((await enrollPassword(headers, password)).status).toBe(200);
		expect((await db.query.usersTable.findFirst({ where: { id: user.id } }))?.hasDownloadedResticPassword).toBe(
			false,
		);
		expect((await enrollPassword(headers, "replacement-password")).status).toBe(403);
		expect(await getRecoveryPasswordProviders(user.id)).toEqual([]);

		const denied = await app.request("/api/v1/system/restic-password", {
			method: "POST",
			headers,
			body: JSON.stringify({ password: "replacement-password" }),
		});
		expect(denied.status).toBe(401);

		const download = await app.request("/api/v1/system/restic-password", {
			method: "POST",
			headers,
			body: JSON.stringify({ password }),
		});
		expect(download.status).toBe(200);
		const resticPassword = await download.text();
		expect(resticPassword).toBe(await cryptoUtils.resolveSecret(membership.organization.secrets!.resticPassword));
		expect((await db.query.usersTable.findFirst({ where: { id: user.id } }))?.hasDownloadedResticPassword).toBe(
			true,
		);

		const exported = await app.request("/api/v1/system/config-export", {
			method: "POST",
			headers,
			body: JSON.stringify({ password, exportPassphrase }),
		});
		expect(exported.status).toBe(200);
		const encryptedConfig = await exported.text();
		expect(encryptedConfig).not.toContain(resticPassword);
		const payload = parseConfigTransferPayload(
			JSON.parse(await decryptConfigTransferPayload(encryptedConfig, exportPassphrase)),
		);
		expect(payload.resticPassword).toBe(resticPassword);

		const deniedExport = await app.request("/api/v1/system/config-export", {
			method: "POST",
			headers,
			body: JSON.stringify({ password: "wrong-password", exportPassphrase }),
		});
		expect(deniedExport.status).toBe(401);
	});

	test("initial password enrollment remains unavailable to organization SSO accounts", async () => {
		const headers = browserHeaders(await signInWithSocial());
		await db.update(account).set({ providerId: "organization-oidc" }).where(eq(account.providerId, provider));

		expect((await enrollPassword(headers)).status).toBe(403);
		expect(await db.query.account.findFirst({ where: { providerId: "credential" } })).toBeUndefined();
	});

	test("social provider password enrollment rejects stale and revoked sessions; signing in again permits enrollment", async () => {
		const headers = browserHeaders(await signInWithSocial());
		const session = (await db.query.sessionsTable.findFirst())!;
		await db
			.update(sessionsTable)
			.set({ createdAt: new Date(Date.now() - 6 * 60 * 1000) })
			.where(eq(sessionsTable.id, session.id));

		expect((await enrollPassword(headers)).status).toBe(401);
		expect(await db.query.account.findFirst({ where: { providerId: "credential" } })).toBeUndefined();

		const renewed = await signInWithSocial("alice@example.com", true, {
			callbackURL: "/download-recovery-key",
			cookie: headers.Cookie,
		});
		expect(renewed.status).toBe(302);
		expect(renewed.headers.get("location")).toBe("/download-recovery-key");

		const renewedHeaders = browserHeaders(renewed);
		expect((await enrollPassword(renewedHeaders)).status).toBe(200);

		await db.delete(sessionsTable);
		expect((await enrollPassword(renewedHeaders)).status).toBe(401);
	});

	test("social provider password enrollment requires a trusted origin and the opt-in server runtime", async () => {
		const headers = browserHeaders(await signInWithSocial());

		expect((await enrollPassword({ ...headers, Origin: "https://evil.example" })).status).toBe(403);
		const { Origin: _origin, ...noOrigin } = headers;
		expect((await enrollPassword(noOrigin)).status).toBe(403);
		providerConfig.enabled = false;
		expect((await enrollPassword(headers)).status).toBe(403);
		providerConfig.enabled = true;
		config.runtime = "desktop";
		try {
			expect((await enrollPassword(headers)).status).toBe(401);
		} finally {
			config.runtime = "server";
		}
		expect(await db.query.account.findFirst({ where: { providerId: "credential" } })).toBeUndefined();
	});

	test.each([false, true])(
		"social signup preserves organization ownership and recovery onboarding with shared mode=%s",
		async (shared) => {
			const originalPolicy = config.sharedInstance;
			config.sharedInstance = { ...originalPolicy, enabled: shared };
			try {
				const response = await signInWithSocial();

				expect(response.status).toBe(302);
				expect(response.headers.get("location")).toBe("/download-recovery-key");
				const user = await db.query.usersTable.findFirst({ where: { email: "alice@example.com" } });
				expect(user).toMatchObject({ role: "user", emailVerified: true, hasDownloadedResticPassword: false });
				expect(user?.username).toBeTruthy();

				const membership = await db.query.member.findFirst({
					where: { userId: user!.id },
					with: { organization: { with: { secrets: true } } },
				});
				expect(membership).toMatchObject({ role: "owner", organization: { name: "Alice's Workspace" } });
				expect(membership?.organization.secrets?.resticPassword).toBeTruthy();
				const session = await db.query.sessionsTable.findFirst({ where: { userId: user!.id } });
				expect(session?.activeOrganizationId).toBe(membership?.organizationId);
			} finally {
				config.sharedInstance = originalPolicy;
			}
		},
	);

	test("social signup and recovery remain available when password login is disabled and registration is enabled", async () => {
		const originalOverrides = config.authPolicyOverrides;
		config.authPolicyOverrides = { passwordLoginDisabled: true, registrationEnabled: true };

		try {
			const signup = await signInWithSocial();
			expect(signup.status).toBe(302);
			expect(signup.headers.get("location")).toBe("/download-recovery-key");
			const headers = browserHeaders(signup);
			expect((await enrollPassword(headers)).status).toBe(200);

			const recovery = await app.request("/api/v1/system/restic-password", {
				method: "POST",
				headers,
				body: JSON.stringify({ password: "google-recovery-password" }),
			});

			expect(recovery.status).toBe(200);
		} finally {
			config.authPolicyOverrides = originalOverrides;
		}
	});

	test("different social provider users get different organizations", async () => {
		await signInWithSocial("alice@example.com");
		await signInWithSocial("bob@example.com");

		const memberships = await db.query.member.findMany();
		expect(memberships).toHaveLength(2);
		expect(new Set(memberships.map((membership) => membership.organizationId)).size).toBe(2);
		expect(memberships.every((membership) => membership.role === "owner")).toBe(true);
	});

	test.each([true, false])(
		"returning users can sign in with global registration disabled and provider signup=%s",
		async (allowSignup) => {
			await signInWithSocial();
			const originalMembership = await db.query.member.findFirst();
			providerConfig.allowSignup = allowSignup;
			await systemService.setRegistrationEnabled(false);
			config.authPolicyOverrides.registrationEnabled = false;

			const response = await signInWithSocial();

			expect(response.status).toBe(302);
			expect(response.headers.get("location")).toBe("/volumes");
			expect(await db.query.member.findMany()).toHaveLength(1);
			expect(await db.query.organization.findMany()).toHaveLength(1);
			expect((await db.query.member.findFirst())?.organizationId).toBe(originalMembership?.organizationId);
		},
	);

	test.each([
		{ saved: false, override: undefined, allowed: false },
		{ saved: true, override: undefined, allowed: true },
		{ saved: false, override: true, allowed: true },
		{ saved: true, override: false, allowed: false },
	])(
		"global registration saved=$saved and env=$override permits social signup=$allowed",
		async ({ saved, override, allowed }) => {
			await systemService.setRegistrationEnabled(saved);
			config.authPolicyOverrides.registrationEnabled = override;

			const response = await signInWithSocial();

			expect(response.status).toBe(302);
			const redirect = new URL(response.headers.get("location")!, config.baseUrl);
			expect(redirect.pathname).toBe(allowed ? "/download-recovery-key" : "/api/v1/auth/login-error");
			expect(redirect.searchParams.get("error")).toBe(allowed ? null : "REGISTRATION_DISABLED");
			expect(await db.query.usersTable.findMany()).toHaveLength(allowed ? 2 : 1);
			expect(await db.query.account.findMany()).toHaveLength(allowed ? 1 : 0);
			expect(await db.query.member.findMany()).toHaveLength(allowed ? 1 : 0);
			expect(await db.query.organization.findMany()).toHaveLength(allowed ? 1 : 0);
			expect(await db.query.sessionsTable.findMany()).toHaveLength(allowed ? 1 : 0);
		},
	);

	test("first administrator can bootstrap through an enabled social provider with global registration disabled", async () => {
		await db.delete(usersTable);
		config.authPolicyOverrides.registrationEnabled = false;

		const response = await signInWithSocial();

		expect(response.headers.get("location")).toBe("/download-recovery-key");
		expect(await db.query.usersTable.findMany()).toHaveLength(1);
		expect(await db.query.usersTable.findFirst()).toMatchObject({ role: "admin" });
		expect(await db.query.member.findFirst()).toMatchObject({ role: "owner" });
		expect(await db.query.organization.findMany()).toHaveLength(1);

		const blocked = await signInWithSocial("bob@example.com");

		expect(blocked.headers.get("location")).toContain("error=REGISTRATION_DISABLED");
		expect(await db.query.usersTable.findMany()).toHaveLength(1);
		expect(await db.query.organization.findMany()).toHaveLength(1);
	});

	test("recovery enrollment accepts normalized trusted origins", async () => {
		const headers = browserHeaders(await signInWithSocial());
		const original = config.trustedOrigins;
		config.trustedOrigins = [...original, "https://*.TRUSTED.example.test:443/"];

		try {
			expect((await enrollPassword({ ...headers, Origin: "https://app.trusted.example.test" })).status).toBe(200);
		} finally {
			config.trustedOrigins = original;
		}
	});

	test("disabled social provider signup creates no user, account, organization, or session", async () => {
		providerConfig.allowSignup = false;
		const otherProviderConfig = getInstanceSsoConfig(provider === "google" ? "github" : "google");
		otherProviderConfig.enabled = true;
		otherProviderConfig.allowSignup = true;

		const response = await signInWithSocial();

		expect(response.headers.get("location")).toContain("error=REGISTRATION_DISABLED");
		expect(await db.query.usersTable.findMany()).toHaveLength(1);
		expect(await db.query.account.findMany()).toHaveLength(0);
		expect(await db.query.organization.findMany()).toHaveLength(0);
		expect(await db.query.sessionsTable.findMany()).toHaveLength(0);
	});

	test("social provider refuses unverified emails before creating any records", async () => {
		const response = await signInWithSocial("unverified@example.com", false);

		expect(response.headers.get("location")).toContain("error=EMAIL_NOT_VERIFIED");
		expect(await db.query.usersTable.findMany()).toHaveLength(1);
		expect(await db.query.account.findMany()).toHaveLength(0);
		expect(await db.query.organization.findMany()).toHaveLength(0);
	});

	test("returning users must still present a verified social provider email", async () => {
		await signInWithSocial();
		await db.delete(sessionsTable);

		const response = await signInWithSocial("alice@example.com", false);

		expect(response.headers.get("location")).toContain("error=EMAIL_NOT_VERIFIED");
		expect(await db.query.sessionsTable.findMany()).toHaveLength(0);
	});

	test("banned social provider users cannot sign in", async () => {
		await signInWithSocial();
		await db.update(usersTable).set({ banned: true }).where(eq(usersTable.email, "alice@example.com"));
		await db.delete(sessionsTable);

		const response = await signInWithSocial();

		expect(response.headers.get("location")).toContain("error=BANNED_USER");
		expect(await db.query.sessionsTable.findMany()).toHaveLength(0);
	});

	test("social provider refuses to link a matching email to an existing local account", async () => {
		const userId = await createUser("alice@example.com");
		await db.insert(account).values({
			id: crypto.randomUUID(),
			userId,
			providerId: "credential",
			accountId: userId,
			password: "existing-password-hash",
		});

		const response = await signInWithSocial();

		expect(response.headers.get("location")).toContain("error=ACCOUNT_LINK_REQUIRED");
		expect(await db.query.account.findMany()).toHaveLength(1);
		expect(await db.query.sessionsTable.findMany()).toHaveLength(0);
		expect(await db.query.organization.findMany()).toHaveLength(0);
	});

	test("matching emails do not link Google and GitHub accounts when both providers are enabled", async () => {
		const otherProvider = provider === "google" ? "github" : "google";
		getInstanceSsoConfig(otherProvider).enabled = true;
		const userId = await createUser("alice@example.com");
		await db.insert(account).values({
			id: crypto.randomUUID(),
			userId,
			providerId: otherProvider,
			accountId: "existing-social-account",
		});

		const response = await signInWithSocial();

		expect(response.headers.get("location")).toContain("error=ACCOUNT_LINK_REQUIRED");
		expect(await db.query.account.findMany()).toHaveLength(1);
		expect(await db.query.sessionsTable.findMany()).toHaveLength(0);
		expect(await db.query.organization.findMany()).toHaveLength(0);
	});

	test("recovery offers only the user's linked provider when both instance providers are enabled", async () => {
		getInstanceSsoConfig(provider === "google" ? "github" : "google").enabled = true;
		await signInWithSocial();
		const user = (await db.query.usersTable.findFirst({ where: { email: "alice@example.com" } }))!;

		expect(await getRecoveryPasswordProviders(user.id)).toEqual([provider]);
	});

	test("startup rejects an organization provider that would collide with social provider accounts", async () => {
		const userId = (await db.query.usersTable.findFirst())!.id;
		const organizationId = crypto.randomUUID();
		await db.insert(organization).values({
			id: organizationId,
			name: "Existing organization",
			slug: "existing-organization",
			createdAt: new Date(),
		});
		await db.insert(ssoProvider).values({
			id: crypto.randomUUID(),
			providerId: provider,
			userId,
			organizationId,
			issuer: "https://accounts.google.com",
			domain: "example.com",
		});

		await expect(assertInstanceSsoConfiguration()).rejects.toThrow(`already uses the ID ${provider}`);
		providerConfig.enabled = false;
		await expect(assertInstanceSsoConfiguration()).resolves.toBeUndefined();
	});
});
