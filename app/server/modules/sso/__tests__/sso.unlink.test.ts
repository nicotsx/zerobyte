import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { createApp } from "~/server/app";
import { config } from "~/server/core/config";
import { db } from "~/server/db/db";
import { auth } from "~/server/lib/auth";
import { account, member, passkey, sessionsTable, ssoProvider } from "~/server/db/schema";
import { systemService } from "~/server/modules/system/system.service";
import { createTestSession } from "~/test/helpers/auth";

const app = createApp();

async function createProvider(organizationId: string) {
	const providerId = crypto.randomUUID();
	await db.insert(ssoProvider).values({
		id: providerId,
		providerId,
		organizationId,
		issuer: "https://issuer.example.com",
		domain: "example.com",
		oidcConfig: { clientId: "test-client" },
	});
	return providerId;
}

async function linkProvider(userId: string, providerId: string) {
	const id = crypto.randomUUID();
	await db.insert(account).values({ id, providerId, userId, accountId: id });
	return id;
}

const findLink = (id: string) => db.query.account.findFirst({ where: { id }, columns: { userId: true } });

const unlink = (providerId: string, headers: Record<string, string>) =>
	app.request(`${config.baseUrl}/api/v1/auth/sso-account-links/providers/${providerId}`, {
		method: "DELETE",
		headers,
	});

test("unlinks the member's provider when password sign-in is available and preserves the member and session", async () => {
	const { headers, user, session, organizationId } = await createTestSession();
	const providerId = await createProvider(organizationId);
	const bindingId = await linkProvider(user.id, providerId);
	await db.insert(account).values({
		id: crypto.randomUUID(),
		providerId: "credential",
		userId: user.id,
		accountId: user.id,
		password: "test-hash",
	});

	const response = await unlink(providerId, headers);

	expect(response.status).toBe(200);
	expect(await findLink(bindingId)).toBeUndefined();
	expect(await db.query.member.findFirst({ where: { userId: user.id, organizationId } })).toBeDefined();
	expect(await db.query.sessionsTable.findFirst({ where: { id: session.id } })).toBeDefined();
	const list = await app.request(`${config.baseUrl}/api/v1/auth/sso-account-links`, { headers });
	expect(await list.json()).toContainEqual(expect.objectContaining({ providerId, linked: false }));
});

test("refuses to remove the only usable method when a password is disabled or the other provider is out of reach", async () => {
	const { headers, user, organizationId } = await createTestSession();
	const providerId = await createProvider(organizationId);
	const bindingId = await linkProvider(user.id, providerId);
	const other = await createTestSession();
	const otherProviderId = await createProvider(other.organizationId);
	await linkProvider(user.id, otherProviderId);
	await db.insert(account).values({
		id: crypto.randomUUID(),
		providerId: "credential",
		userId: user.id,
		accountId: user.id,
		password: "test-hash",
	});
	await systemService.setPasswordLoginDisabled(true);

	try {
		const response = await unlink(providerId, headers);

		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({
			message: "Add another sign-in method before unlinking this provider.",
		});
		expect(await findLink(bindingId)).toEqual({ userId: user.id });

		const directResponse = await app.request(`${config.baseUrl}/api/auth/unlink-account`, {
			method: "POST",
			headers: { ...headers, "Content-Type": "application/json" },
			body: JSON.stringify({ accountId: bindingId }),
		});
		expect(directResponse.status).toBe(404);
		expect(await findLink(bindingId)).toEqual({ userId: user.id });

		await db.insert(member).values({
			id: crypto.randomUUID(),
			userId: user.id,
			organizationId: other.organizationId,
			role: "member",
			createdAt: new Date(),
		});

		const withAlternate = await unlink(providerId, headers);
		expect(withAlternate.status).toBe(200);
		expect(await findLink(bindingId)).toBeUndefined();
	} finally {
		await systemService.setPasswordLoginDisabled(false);
	}
});

test("allows unlinking when the user has a passkey and no password", async () => {
	const { headers, user, organizationId } = await createTestSession();
	const providerId = await createProvider(organizationId);
	const bindingId = await linkProvider(user.id, providerId);
	await db.insert(passkey).values({
		id: crypto.randomUUID(),
		userId: user.id,
		name: "Test passkey",
		credentialID: crypto.randomUUID(),
		publicKey: "test-public-key",
		counter: 0,
		deviceType: "singleDevice",
		backedUp: false,
	});

	const response = await unlink(providerId, headers);

	expect(response.status).toBe(200);
	expect(await findLink(bindingId)).toBeUndefined();
});

test("members can only unlink their own bindings from the browser session they control", async () => {
	const { headers, user, session, organizationId } = await createTestSession();
	const providerId = await createProvider(organizationId);
	const other = await createTestSession();
	const otherBindingId = await linkProvider(other.user.id, providerId);

	expect((await unlink(providerId, headers)).status).toBe(404);
	expect(await findLink(otherBindingId)).toEqual({ userId: other.user.id });

	const bindingId = await linkProvider(user.id, providerId);
	await db.update(sessionsTable).set({ impersonatedBy: other.user.id }).where(eq(sessionsTable.id, session.id));

	expect((await unlink(providerId, headers)).status).toBe(401);
	expect(await findLink(bindingId)).toEqual({ userId: user.id });
});

test("requires a recent sign-in even when the browser session is otherwise valid", async () => {
	const { headers, user, session, organizationId } = await createTestSession();
	const providerId = await createProvider(organizationId);
	const bindingId = await linkProvider(user.id, providerId);
	const { sessionConfig } = await auth.$context;
	await db
		.update(sessionsTable)
		.set({
			createdAt: new Date(Date.now() - sessionConfig.freshAge * 1_000 - 60_000),
			expiresAt: new Date(Date.now() + 60_000),
		})
		.where(eq(sessionsTable.id, session.id));

	const response = await unlink(providerId, headers);

	expect(response.status).toBe(403);
	expect(await response.json()).toEqual({ message: "Sign in again before unlinking this provider." });
	expect(await findLink(bindingId)).toEqual({ userId: user.id });
});
