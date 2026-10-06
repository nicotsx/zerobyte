import { afterEach, beforeEach, expect, test } from "vitest";
import { inArray } from "drizzle-orm";
import { createApp } from "~/server/app";
import { config } from "~/server/core/config";
import { PASSWORD_LOGIN_DISABLED_KEY, REGISTRATION_ENABLED_KEY } from "~/server/core/constants";
import { db } from "~/server/db/db";
import { appMetadataTable } from "~/server/db/schema";
import { createTestSessionWithGlobalAdmin } from "~/test/helpers/auth";
import { systemService } from "../system.service";

const app = createApp();
const settings = [
	{
		path: "password-login-status",
		field: "disabled",
		override: "passwordLoginDisabled",
		env: "DISABLE_PASSWORD_LOGIN",
		key: PASSWORD_LOGIN_DISABLED_KEY,
	},
	{
		path: "registration-status",
		field: "enabled",
		override: "registrationEnabled",
		env: "ENABLE_REGISTRATIONS",
		key: REGISTRATION_ENABLED_KEY,
	},
] as const;

beforeEach(async () => {
	config.authPolicyOverrides = { passwordLoginDisabled: undefined, registrationEnabled: undefined };
	await db.delete(appMetadataTable).where(
		inArray(
			appMetadataTable.key,
			settings.map((setting) => setting.key),
		),
	);
});

afterEach(() => {
	config.authPolicyOverrides = { passwordLoginDisabled: undefined, registrationEnabled: undefined };
});

test.each(settings.flatMap((setting) => [true, false].map((forced) => ({ ...setting, forced }))))(
	"$env=$forced overrides the saved setting, blocks edits, and preserves the saved value",
	async ({ path, field, override, env, key, forced }) => {
		const { headers } = await createTestSessionWithGlobalAdmin();
		const saved = !forced;
		const now = Date.now();
		await db.insert(appMetadataTable).values({ key, value: JSON.stringify(saved), createdAt: now, updatedAt: now });
		config.authPolicyOverrides[override] = forced;

		const status = await app.request(`/api/v1/system/${path}`, { headers });
		expect(status.status).toBe(200);
		expect(await status.json()).toEqual({ [field]: forced, forcedByEnvironment: true });

		for (const requested of [true, false]) {
			const update = await app.request(`/api/v1/system/${path}`, {
				method: "PUT",
				headers: { ...headers, "Content-Type": "application/json" },
				body: JSON.stringify({ [field]: requested }),
			});

			expect(update.status).toBe(403);
			expect(await update.json()).toMatchObject({ message: expect.stringContaining(env) });
		}

		expect((await db.query.appMetadataTable.findFirst({ where: { key } }))?.value).toBe(JSON.stringify(saved));
		config.authPolicyOverrides[override] = undefined;

		const restored = await app.request(`/api/v1/system/${path}`, { headers });
		expect(await restored.json()).toEqual({ [field]: saved, forcedByEnvironment: false });
	},
);

test.each(settings)("$path remains editable without an env override", async ({ path, field }) => {
	const { headers } = await createTestSessionWithGlobalAdmin();

	for (const value of [true, false]) {
		const update = await app.request(`/api/v1/system/${path}`, {
			method: "PUT",
			headers: { ...headers, "Content-Type": "application/json" },
			body: JSON.stringify({ [field]: value }),
		});

		expect(update.status).toBe(200);
		expect(await update.json()).toEqual({ [field]: value, forcedByEnvironment: false });
	}
});

test("password login env override governs real username/email sign-in and password signup", async () => {
	await systemService.setPasswordLoginDisabled(true);
	config.authPolicyOverrides.passwordLoginDisabled = false;
	config.authPolicyOverrides.registrationEnabled = true;
	const username = `policy-${Bun.randomUUIDv7().slice(-12)}`;
	const email = `${username}@example.com`;
	const password = "policy-password-123";
	const headers = { "Content-Type": "application/json", Origin: config.baseUrl };
	const signup = await app.request(`${config.baseUrl}/api/auth/sign-up/email`, {
		method: "POST",
		headers,
		body: JSON.stringify({ username, email, password, name: "Policy user" }),
	});
	expect(signup.status).toBe(200);

	for (const disabled of [false, true]) {
		config.authPolicyOverrides.passwordLoginDisabled = disabled;

		for (const method of ["username", "email"]) {
			const login = await app.request(`${config.baseUrl}/api/auth/sign-in/${method}`, {
				method: "POST",
				headers,
				body: JSON.stringify({ username, email, password }),
			});

			expect(login.status).toBe(disabled ? 403 : 200);
		}
	}

	const blockedSignup = await app.request(`${config.baseUrl}/api/auth/sign-up/email`, {
		method: "POST",
		headers,
		body: JSON.stringify({
			username: "blocked-user",
			email: "blocked-user@example.com",
			password,
			name: "Blocked",
		}),
	});
	expect(blockedSignup.status).toBe(403);
	expect(await db.query.usersTable.findFirst({ where: { email: "blocked-user@example.com" } })).toBeUndefined();
});

test.each([true, false])(
	"registration env override %s governs password signup despite the opposite saved setting",
	async (enabled) => {
		await createTestSessionWithGlobalAdmin();
		await systemService.setRegistrationEnabled(!enabled);
		config.authPolicyOverrides.registrationEnabled = enabled;
		const username = `registration-${Bun.randomUUIDv7().slice(-12)}`;
		const email = `${username}@example.com`;

		const signup = await app.request(`${config.baseUrl}/api/auth/sign-up/email`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: config.baseUrl },
			body: JSON.stringify({ username, email, password: "registration-password", name: "New user" }),
		});

		expect(signup.status).toBe(enabled ? 200 : 403);
		expect(Boolean(await db.query.usersTable.findFirst({ where: { email } }))).toBe(enabled);
	},
);
