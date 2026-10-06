import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { http, HttpResponse, server as network } from "~/test/msw/server";
import { eq } from "drizzle-orm";
import { config } from "~/server/core/config";
import { db } from "~/server/db/db";
import { account, member, organization, sessionsTable, usersTable, verification } from "~/server/db/schema";
import { systemService } from "~/server/modules/system/system.service";
import { getInstanceSsoConfig } from "../social-providers";

config.googleSso = {
	enabled: true,
	allowSignup: true,
	clientId: "test-google-client",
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

describe.each(["google", "github"] as const)("%s account linking", (provider) => {
	const providerConfig = getInstanceSsoConfig(provider);
	const social = context.socialProviders.find((entry) => entry.id === provider)!;

	beforeEach(async () => {
		config.runtime = "server";
		config.googleSso.enabled = false;
		config.githubSso.enabled = false;
		providerConfig.enabled = true;
		providerConfig.allowSignup = false;
		await systemService.setRegistrationEnabled(true);
		await systemService.setPasswordLoginDisabled(false);
		await db.delete(sessionsTable);
		await db.delete(account);
		await db.delete(member);
		await db.delete(organization);
		await db.delete(usersTable);
		await db.delete(verification);
	});

	afterEach(() => {
		config.runtime = "server";
		vi.restoreAllMocks();
		network.resetHandlers();
	});

	async function signup(email = "alice@example.com") {
		const response = await app.request(`${config.baseUrl}/api/auth/sign-up/email`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: config.baseUrl },
			body: JSON.stringify({
				email,
				name: "Alice",
				username: email.split("@")[0],
				password: "local-password-123",
			}),
		});
		expect(response.status).toBe(200);

		const cookie = response.headers
			.getSetCookie()
			.map((value) => value.split(";")[0])
			.join("; ");
		const user = (await db.query.usersTable.findFirst({ where: { email } }))!;

		return { cookie, user };
	}

	async function start(cookie: string, link = true, extraBody = {}) {
		return app.request(`${config.baseUrl}/api/auth/${link ? "link-social" : "sign-in/social"}`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: config.baseUrl, Cookie: cookie },
			body: JSON.stringify({
				provider,
				callbackURL: "/settings/security",
				errorCallbackURL: "/settings/security?socialLink=error",
				...extraBody,
			}),
		});
	}

	async function callback(started: Response, cookie: string, email = "alice@example.com", verified = true) {
		expect(started.status).toBe(200);
		if (provider === "google") {
			vi.spyOn(social, "validateAuthorizationCode").mockResolvedValue({
				accessToken: "test-token",
				scopes: ["openid", "email", "profile"],
			});
			vi.spyOn(social, "getUserInfo").mockResolvedValue({
				user: { name: "Alice", email, emailVerified: verified },
				data: { sub: "provider-account-id", email, email_verified: verified },
			});
		} else {
			network.use(
				http.post("https://github.com/login/oauth/access_token", () =>
					HttpResponse.json({
						access_token: "test-token",
						token_type: "bearer",
						scope: "read:user,user:email",
					}),
				),
				http.get("https://api.github.com/user", () =>
					HttpResponse.json({ id: 42, login: "alice", name: "Alice", email: null }),
				),
				http.get("https://api.github.com/user/emails", () =>
					HttpResponse.json([{ email, primary: true, verified }]),
				),
			);
		}
		const { url } = (await started.json()) as { url: string };
		const target = new URL(`/api/auth/callback/${provider}`, config.baseUrl);
		target.searchParams.set("state", new URL(url).searchParams.get("state")!);
		target.searchParams.set("code", "test-code");
		const stateCookies = started.headers
			.getSetCookie()
			.map((value) => value.split(";")[0])
			.join("; ");

		return app.request(target.toString(), {
			headers: { Cookie: [cookie, stateCookies].filter(Boolean).join("; ") },
		});
	}

	test("explicit linking works with signup closed, preserves the user and organization, and enables subsequent social login", async () => {
		const { cookie, user } = await signup();
		await db.update(usersTable).set({ role: "user" }).where(eq(usersTable.id, user.id));
		await db.update(member).set({ role: "member" }).where(eq(member.userId, user.id));
		const memberships = await db.query.member.findMany();
		const organizations = await db.query.organization.findMany();
		await systemService.setRegistrationEnabled(false);
		await systemService.setPasswordLoginDisabled(true);

		const response = await callback(await start(cookie), cookie);

		expect(response.headers.get("location")).toBe("/settings/security");
		expect(await db.query.account.findFirst({ where: { providerId: provider } })).toMatchObject({
			userId: user.id,
		});
		expect(await db.query.usersTable.findMany()).toHaveLength(1);
		expect(await db.query.usersTable.findFirst({ where: { id: user.id } })).toMatchObject({
			emailVerified: true,
			role: "user",
		});
		expect(await db.query.member.findMany()).toEqual(memberships);
		expect(await db.query.organization.findMany()).toEqual(organizations);

		await db.delete(sessionsTable);
		const signIn = await callback(await start("", false), "");
		expect(signIn.headers.get("location")).toBe("/settings/security");
		expect(await db.query.sessionsTable.findFirst()).toMatchObject({
			userId: user.id,
			activeOrganizationId: memberships[0]?.organizationId,
		});
	});

	test.each([false, true])(
		"normal sign-in cannot implicitly link a matching email, even with a session cookie=%s",
		async (includeCookie) => {
			const { cookie } = await signup();
			const browserCookie = includeCookie ? cookie : "";

			const response = await callback(await start(browserCookie, false), browserCookie);

			expect(response.headers.get("location")).toContain("error=ACCOUNT_LINK_REQUIRED");
			expect(await db.query.account.findFirst({ where: { providerId: provider } })).toBeUndefined();
		},
	);

	test.each([
		{ email: "different@example.com", verified: true },
		{ email: "alice@example.com", verified: false },
	])("linking rejects email=$email and verified=$verified", async ({ email, verified }) => {
		const { cookie } = await signup();

		const response = await callback(await start(cookie), cookie, email, verified);

		expect(response.headers.get("location")).toContain("socialLink=error");
		expect(await db.query.account.findFirst({ where: { providerId: provider } })).toBeUndefined();
	});

	test.each(["revoked", "different-user", "provider-disabled", "banned"])(
		"OAuth callback rejects a %s session or provider",
		async (reason) => {
			const { cookie, user } = await signup();
			const started = await start(cookie);
			const otherCookie = reason === "different-user" ? (await signup("bob@example.com")).cookie : cookie;
			if (reason === "revoked") await db.delete(sessionsTable);
			if (reason === "provider-disabled") providerConfig.enabled = false;
			if (reason === "banned")
				await db.update(usersTable).set({ banned: true }).where(eq(usersTable.id, user.id));

			const response = await callback(started, otherCookie);

			expect(response.headers.get("location")).toContain("socialLink=error");
			expect(await db.query.account.findFirst({ where: { providerId: provider } })).toBeUndefined();
		},
	);

	test("a social identity already linked to another user cannot be transferred or merge organizations", async () => {
		const alice = await signup();
		expect((await callback(await start(alice.cookie), alice.cookie)).headers.get("location")).toBe(
			"/settings/security",
		);
		const bob = await signup("bob@example.com");
		const memberships = await db.query.member.findMany();

		const response = await callback(await start(bob.cookie), bob.cookie, "bob@example.com");

		expect(response.headers.get("location")).toContain("socialLink=error");
		expect(await db.query.account.findFirst({ where: { providerId: provider } })).toMatchObject({
			userId: alice.user.id,
		});
		expect(await db.query.member.findMany()).toEqual(memberships);
	});

	test("a new session for the same user cannot resume a revoked linking flow", async () => {
		const { cookie } = await signup();
		const originalSession = (await db.query.sessionsTable.findFirst())!;
		const started = await start(cookie);
		const login = await app.request(`${config.baseUrl}/api/auth/sign-in/username`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: config.baseUrl },
			body: JSON.stringify({ username: "alice", password: "local-password-123" }),
		});
		expect(login.status).toBe(200);
		const newCookie = login.headers
			.getSetCookie()
			.map((value) => value.split(";")[0])
			.join("; ");
		await db.delete(sessionsTable).where(eq(sessionsTable.id, originalSession.id));

		const response = await callback(started, newCookie);

		expect(response.headers.get("location")).toContain("/settings/security?socialLink=error");
		expect(await db.query.account.findFirst({ where: { providerId: provider } })).toBeUndefined();
	});

	test("linking requires authentication and an enabled server provider, and only supports redirect OAuth", async () => {
		expect((await start("")).status).toBe(401);
		const { cookie } = await signup();
		expect((await start(cookie, true, { idToken: { token: "test-token" } })).status).toBe(400);
		providerConfig.enabled = false;
		expect((await start(cookie)).status).toBe(403);
		providerConfig.enabled = true;
		config.runtime = "desktop";
		expect((await start(cookie)).status).toBe(401);
		expect(await db.query.account.findFirst({ where: { providerId: provider } })).toBeUndefined();
	});
});
