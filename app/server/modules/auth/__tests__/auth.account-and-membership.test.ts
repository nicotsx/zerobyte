import { config } from "~/server/core/config";
import { beforeEach, describe, expect, test } from "vitest";
import { db, sqlite } from "~/server/db/db";
import { account, apikey, member, organization, sessionsTable, ssoProvider, usersTable } from "~/server/db/schema";
import {
	createMembership,
	createOrganization,
	createSession,
	createUser,
	dropTrigger,
	escapeSqlLiteral,
	randomId,
	randomSlug,
} from "~/test/helpers/user-org";
import { authService } from "../auth.service";
import { systemService } from "../../system/system.service";

const DELETE_USER_ACCOUNT_ROLLBACK_TRIGGER = "delete_user_account_abort";
const REMOVE_ORG_MEMBER_ROLLBACK_TRIGGER = "remove_org_member_reassign_abort";

async function createAccount({ userId, providerId }: { userId: string; providerId: string }) {
	const id = randomId();

	await db.insert(account).values({
		id,
		accountId: providerId === "credential" ? userId : randomSlug("account"),
		providerId,
		userId,
		password: providerId === "credential" ? "password-hash" : null,
	});

	return id;
}

async function createUsableSsoAccount(userId: string) {
	const organizationId = await createOrganization("SSO organization");
	await createMembership({ userId, organizationId, role: "member" });

	const providerId = randomSlug("oidc");
	await db.insert(ssoProvider).values({
		id: randomId(),
		providerId,
		organizationId,
		issuer: "https://issuer.example.com",
		domain: "example.com",
		oidcConfig: { clientId: "test-client" },
	});

	return createAccount({ userId, providerId });
}

async function createApiKeyRecord({ userId, organizationId }: { userId: string; organizationId: string }) {
	const id = randomId();

	await db.insert(apikey).values({
		id,
		referenceId: userId,
		key: randomSlug("api-key"),
		metadata: JSON.stringify({ organizationId }),
	});

	return id;
}

describe("authService account and membership management", () => {
	beforeEach(async () => {
		dropTrigger(DELETE_USER_ACCOUNT_ROLLBACK_TRIGGER);
		dropTrigger(REMOVE_ORG_MEMBER_ROLLBACK_TRIGGER);
		await db.delete(apikey);
		await db.delete(account);
		await db.delete(ssoProvider);
		await db.delete(member);
		await db.delete(sessionsTable);
		await db.delete(organization);
		await db.delete(usersTable);
	});

	test("deleteUserAccount removes the selected account and keeps existing sessions", async () => {
		const userId = await createUser(`${randomSlug("user")}@example.com`);
		const credentialAccountId = await createAccount({
			userId,
			providerId: "credential",
		});
		await createUsableSsoAccount(userId);
		await createSession({ userId, activeOrganizationId: null });

		const result = await authService.deleteUserAccount(userId, credentialAccountId);

		expect(result).toEqual({ lastAccount: false, notFound: false });

		const deletedAccount = await db.query.account.findFirst({
			where: { id: credentialAccountId },
			columns: { id: true },
		});
		const remainingSessions = await db.query.sessionsTable.findMany({
			where: { userId },
			columns: { id: true },
		});

		expect(deletedAccount).toBeUndefined();
		expect(remainingSessions).toHaveLength(1);
	});

	test("only enabled social accounts count as a remaining sign-in method", async () => {
		const userId = await createUser("linked@example.com");
		const oidc = await createUsableSsoAccount(userId);
		await createAccount({ userId, providerId: "google" });

		const original = config.googleSso.enabled;
		try {
			config.googleSso.enabled = false;
			expect(await authService.deleteUserAccount(userId, oidc)).toMatchObject({ lastAccount: true });
			config.googleSso.enabled = true;
			expect(await authService.deleteUserAccount(userId, oidc)).toEqual({ lastAccount: false, notFound: false });
		} finally {
			config.googleSso.enabled = original;
		}
	});

	test("deleteUserAccount returns notFound when the account does not belong to the user", async () => {
		const userId = await createUser(`${randomSlug("user")}@example.com`);
		await createAccount({ userId, providerId: "credential" });
		await createAccount({ userId, providerId: "oidc-acme" });

		const result = await authService.deleteUserAccount(userId, randomId());

		expect(result).toEqual({ lastAccount: false, notFound: true });
	});

	test("deleteUserAccount refuses to delete when it is the user's last account", async () => {
		const userId = await createUser(`${randomSlug("user")}@example.com`);
		const onlyAccountId = await createAccount({
			userId,
			providerId: "credential",
		});

		const result = await authService.deleteUserAccount(userId, onlyAccountId);

		expect(result).toEqual({ lastAccount: true, notFound: false });

		const existingAccount = await db.query.account.findFirst({
			where: { id: onlyAccountId },
			columns: { id: true },
		});

		expect(existingAccount).toEqual({ id: onlyAccountId });
	});

	test("deleteUserAccount refuses to remove the only usable method when password login is disabled", async () => {
		const userId = await createUser(`${randomSlug("user")}@example.com`);
		await createAccount({ userId, providerId: "credential" });
		const oidcAccountId = await createUsableSsoAccount(userId);
		await systemService.setPasswordLoginDisabled(true);

		try {
			expect(await authService.deleteUserAccount(userId, oidcAccountId)).toEqual({
				lastAccount: true,
				notFound: false,
			});
			expect(await db.query.account.findFirst({ where: { id: oidcAccountId } })).toBeDefined();
		} finally {
			await systemService.setPasswordLoginDisabled(false);
		}
	});

	test("deleteUserAccount leaves accounts untouched when deletion fails", async () => {
		const userId = await createUser(`${randomSlug("user")}@example.com`);
		const credentialAccountId = await createAccount({
			userId,
			providerId: "credential",
		});
		const oidcAccountId = await createUsableSsoAccount(userId);
		await createSession({ userId, activeOrganizationId: null });

		sqlite.exec(`
			CREATE TRIGGER ${DELETE_USER_ACCOUNT_ROLLBACK_TRIGGER}
			BEFORE DELETE ON account
			WHEN OLD.id = '${escapeSqlLiteral(credentialAccountId)}'
			BEGIN
				SELECT RAISE(ABORT, 'forced deleteUserAccount rollback');
			END;
		`);

		try {
			await expect(authService.deleteUserAccount(userId, credentialAccountId)).rejects.toMatchObject({
				cause: { message: "forced deleteUserAccount rollback" },
			});
		} finally {
			dropTrigger(DELETE_USER_ACCOUNT_ROLLBACK_TRIGGER);
		}

		const remainingAccounts = await db.query.account.findMany({
			where: { userId },
			columns: { id: true },
		});
		const remainingSessions = await db.query.sessionsTable.findMany({
			where: { userId },
			columns: { id: true },
		});

		expect(remainingAccounts).toHaveLength(2);
		expect(remainingAccounts).toEqual(expect.arrayContaining([{ id: credentialAccountId }, { id: oidcAccountId }]));
		expect(remainingSessions).toHaveLength(1);
	});

	test("removeOrgMember rehomes active sessions to another organization membership", async () => {
		const userId = await createUser(`${randomSlug("user")}@example.com`);
		const removedOrgId = await createOrganization("Removed Org");
		const fallbackOrgId = await createOrganization("Fallback Org");
		const membershipId = await createMembership({
			userId,
			organizationId: removedOrgId,
			role: "member",
		});
		await createMembership({
			userId,
			organizationId: fallbackOrgId,
			role: "member",
		});
		await createSession({ userId, activeOrganizationId: removedOrgId });

		const result = await authService.removeOrgMember(membershipId, removedOrgId);

		expect(result).toEqual({ found: true, isOwner: false });

		const session = await db.query.sessionsTable.findFirst({
			where: { userId },
			columns: { activeOrganizationId: true },
		});
		const removedMembership = await db.query.member.findFirst({
			where: { id: membershipId },
			columns: { id: true },
		});

		expect(session?.activeOrganizationId).toBe(fallbackOrgId);
		expect(removedMembership).toBeUndefined();
	});

	test("removeOrgMember revokes sessions when the removed user has no fallback organization", async () => {
		const userId = await createUser(`${randomSlug("user")}@example.com`);
		const removedOrgId = await createOrganization("Removed Org");
		const membershipId = await createMembership({
			userId,
			organizationId: removedOrgId,
			role: "member",
		});
		await createSession({ userId, activeOrganizationId: removedOrgId });

		const result = await authService.removeOrgMember(membershipId, removedOrgId);

		expect(result).toEqual({ found: true, isOwner: false });

		const remainingSessions = await db.query.sessionsTable.findMany({
			where: { userId },
			columns: { id: true },
		});
		const removedMembership = await db.query.member.findFirst({
			where: { id: membershipId },
			columns: { id: true },
		});

		expect(remainingSessions).toHaveLength(0);
		expect(removedMembership).toBeUndefined();
	});

	test("removeOrgMember deletes API keys for the removed organization only", async () => {
		const userId = await createUser(`${randomSlug("user")}@example.com`);
		const removedOrgId = await createOrganization("Removed Org");
		const fallbackOrgId = await createOrganization("Fallback Org");
		const membershipId = await createMembership({
			userId,
			organizationId: removedOrgId,
			role: "member",
		});
		await createMembership({
			userId,
			organizationId: fallbackOrgId,
			role: "member",
		});
		const removedOrgApiKeyId = await createApiKeyRecord({ userId, organizationId: removedOrgId });
		const fallbackOrgApiKeyId = await createApiKeyRecord({ userId, organizationId: fallbackOrgId });

		const result = await authService.removeOrgMember(membershipId, removedOrgId);

		expect(result).toEqual({ found: true, isOwner: false });

		const removedOrgApiKey = await db.query.apikey.findFirst({
			where: { id: removedOrgApiKeyId },
			columns: { id: true },
		});
		const fallbackOrgApiKey = await db.query.apikey.findFirst({
			where: { id: fallbackOrgApiKeyId },
			columns: { id: true },
		});

		expect(removedOrgApiKey).toBeUndefined();
		expect(fallbackOrgApiKey).toEqual({ id: fallbackOrgApiKeyId });
	});

	test("removeOrgMember rolls back membership removal when session reassignment fails", async () => {
		const userId = await createUser(`${randomSlug("user")}@example.com`);
		const removedOrgId = await createOrganization("Removed Org");
		const fallbackOrgId = await createOrganization("Fallback Org");
		const membershipId = await createMembership({
			userId,
			organizationId: removedOrgId,
			role: "member",
		});
		await createMembership({
			userId,
			organizationId: fallbackOrgId,
			role: "member",
		});
		await createSession({ userId, activeOrganizationId: removedOrgId });
		const apiKeyId = await createApiKeyRecord({ userId, organizationId: removedOrgId });

		sqlite.exec(`
			CREATE TRIGGER ${REMOVE_ORG_MEMBER_ROLLBACK_TRIGGER}
			BEFORE UPDATE OF active_organization_id ON sessions_table
			WHEN OLD.user_id = '${escapeSqlLiteral(userId)}'
				AND NEW.active_organization_id = '${escapeSqlLiteral(fallbackOrgId)}'
			BEGIN
				SELECT RAISE(ABORT, 'forced removeOrgMember rollback');
			END;
		`);

		try {
			await expect(authService.removeOrgMember(membershipId, removedOrgId)).rejects.toMatchObject({
				cause: { message: "forced removeOrgMember rollback" },
			});
		} finally {
			dropTrigger(REMOVE_ORG_MEMBER_ROLLBACK_TRIGGER);
		}

		const session = await db.query.sessionsTable.findFirst({
			where: { userId },
			columns: { activeOrganizationId: true },
		});
		const removedMembership = await db.query.member.findFirst({
			where: { id: membershipId },
			columns: { id: true },
		});
		const apiKey = await db.query.apikey.findFirst({
			where: { id: apiKeyId },
			columns: { id: true },
		});

		expect(session?.activeOrganizationId).toBe(removedOrgId);
		expect(removedMembership).toEqual({ id: membershipId });
		expect(apiKey).toEqual({ id: apiKeyId });
	});

	test("removeOrgMember returns isOwner=true and does not remove owner membership", async () => {
		const userId = await createUser(`${randomSlug("user")}@example.com`);
		const orgId = await createOrganization("Owner Org");
		const membershipId = await createMembership({
			userId,
			organizationId: orgId,
			role: "owner",
		});
		const apiKeyId = await createApiKeyRecord({ userId, organizationId: orgId });

		const result = await authService.removeOrgMember(membershipId, orgId);

		expect(result).toEqual({ found: true, isOwner: true });

		const existingMembership = await db.query.member.findFirst({
			where: { id: membershipId },
			columns: { id: true, role: true },
		});
		const existingApiKey = await db.query.apikey.findFirst({
			where: { id: apiKeyId },
			columns: { id: true },
		});

		expect(existingMembership).toEqual({ id: membershipId, role: "owner" });
		expect(existingApiKey).toEqual({ id: apiKeyId });
	});

	test("removeOrgMember returns found=false for missing membership and leaves members/sessions unchanged", async () => {
		const userId = await createUser(`${randomSlug("user")}@example.com`);
		const orgId = await createOrganization("Existing Org");
		const otherOrgId = await createOrganization("Other Org");
		const membershipId = await createMembership({
			userId,
			organizationId: orgId,
			role: "member",
		});
		await createMembership({
			userId,
			organizationId: otherOrgId,
			role: "member",
		});
		await createSession({ userId, activeOrganizationId: orgId });
		const apiKeyId = await createApiKeyRecord({ userId, organizationId: orgId });

		const membersBefore = await db.query.member.findMany({
			where: { userId },
			columns: { id: true },
		});
		const sessionsBefore = await db.query.sessionsTable.findMany({
			where: { userId },
			columns: { id: true, activeOrganizationId: true },
		});

		const result = await authService.removeOrgMember(randomId(), orgId);

		expect(result).toEqual({ found: false, isOwner: false });

		const membersAfter = await db.query.member.findMany({
			where: { userId },
			columns: { id: true },
		});
		const sessionsAfter = await db.query.sessionsTable.findMany({
			where: { userId },
			columns: { id: true, activeOrganizationId: true },
		});
		const membershipStillExists = await db.query.member.findFirst({
			where: { id: membershipId },
			columns: { id: true },
		});
		const apiKeyStillExists = await db.query.apikey.findFirst({
			where: { id: apiKeyId },
			columns: { id: true },
		});

		expect(membersAfter).toEqual(membersBefore);
		expect(sessionsAfter).toEqual(sessionsBefore);
		expect(membershipStillExists).toEqual({ id: membershipId });
		expect(apiKeyStillExists).toEqual({ id: apiKeyId });
	});
});
