import { AsyncLocalStorage } from "node:async_hooks";
import type { GenericEndpointContext } from "better-auth";
import { addOAuthServerContext, APIError, getOAuthState } from "better-auth/api";
import { and, eq, gt } from "drizzle-orm";
import { z } from "zod";
import { db } from "~/server/db/db";
import { account, verification } from "~/server/db/schema";
import { ACCOUNT_LINK_REQUIRED_DESCRIPTION } from "~/lib/sso-errors";
import { getSsoProviderIdentity } from "./sso-configuration";
import { normalizeEmail } from "./utils/sso-context";

export const SSO_LINK_CONFIRMATION_REQUIRED = "SSO_LINK_CONFIRMATION_REQUIRED";
export const SSO_ACCOUNT_LINK_RETURN_PATH = "/settings?scope=personal";

const STATE_KEY = "zerobyteAccountLink";
const INTENT_IDENTIFIER = "sso-account-link";
const CONFIRMATION_IDENTIFIER = "sso-account-link-confirmation";
const INTENT_TTL_MS = 10 * 60 * 1000;

const accountLinkSchema = z.object({
	id: z.uuid(),
	userId: z.string(),
	email: z.string(),
	sessionId: z.string(),
	organizationId: z.string(),
	providerId: z.string(),
	providerIdentity: z.object({
		id: z.string(),
		issuer: z.string(),
		clientId: z.string(),
		discoveryEndpoint: z.string(),
	}),
});

const confirmationSchema = z.object({
	link: accountLinkSchema,
	accountId: z.string().min(1),
	providerEmail: z.string().min(1),
});

type SsoAccountLink = z.infer<typeof accountLinkSchema>;
type LinkConfirmation = z.infer<typeof confirmationSchema>;
type LinkDatabase = Pick<typeof db, "query">;

const pendingLink = new AsyncLocalStorage<SsoAccountLink>();

export async function startSsoAccountLink<T>(
	link: Omit<SsoAccountLink, "id" | "providerIdentity">,
	signIn: (linkId: string) => Promise<T>,
): Promise<T | null> {
	const providerIdentity = getSsoProviderIdentity(link.providerId, link.organizationId);
	if (!providerIdentity) return null;

	const existingAccount = db.query.account
		.findFirst({
			where: { userId: link.userId, providerId: link.providerId },
			columns: { id: true },
		})
		.sync();
	if (existingAccount) return null;

	const id = Bun.randomUUIDv7();
	await db.insert(verification).values({
		id,
		identifier: INTENT_IDENTIFIER,
		value: link.userId,
		expiresAt: new Date(Date.now() + INTENT_TTL_MS),
	});

	return pendingLink.run({ ...link, id, providerIdentity }, () => signIn(id));
}

export async function attachSsoAccountLink(ctx: GenericEndpointContext) {
	if (ctx.path !== "/sign-in/sso") return;

	const link = pendingLink.getStore();
	if (link) await addOAuthServerContext({ [STATE_KEY]: link });
}

export function accountLinkRequired() {
	return new APIError("FORBIDDEN", {
		code: "ACCOUNT_LINK_REQUIRED",
		message: ACCOUNT_LINK_REQUIRED_DESCRIPTION,
	});
}

export async function getSsoAccountLink() {
	const state = await getOAuthState();
	const link = state?.serverContext?.[STATE_KEY];
	if (link === undefined) return null;

	const result = accountLinkSchema.safeParse(link);
	if (!result.success) throw accountLinkRequired();

	return result.data;
}

function isLinkCurrent(database: LinkDatabase, link: SsoAccountLink, sessionToken: string, now: Date) {
	const session = database.query.sessionsTable
		.findFirst({
			where: {
				id: link.sessionId,
				token: sessionToken,
				userId: link.userId,
				activeOrganizationId: link.organizationId,
				expiresAt: { gt: now },
				impersonatedBy: { isNull: true },
			},
			columns: { id: true, authSource: true },
			with: { user: { columns: { email: true, banned: true } } },
		})
		.sync();

	if (!session?.user || session.authSource !== "browser-session" || session.user.banned) return false;
	if (normalizeEmail(session.user.email) !== link.email) return false;

	const membership = database.query.member
		.findFirst({
			where: { userId: link.userId, organizationId: link.organizationId },
			columns: { id: true },
		})
		.sync();
	if (!membership) return false;

	const provider = getSsoProviderIdentity(link.providerId, link.organizationId, database.query);

	return (
		provider?.id === link.providerIdentity.id &&
		provider.issuer === link.providerIdentity.issuer &&
		provider.discoveryEndpoint === link.providerIdentity.discoveryEndpoint &&
		provider.clientId === link.providerIdentity.clientId
	);
}

function hasConflictingLink(database: LinkDatabase, { link, accountId }: LinkConfirmation) {
	return !!database.query.account
		.findFirst({
			where: {
				providerId: link.providerId,
				OR: [{ accountId }, { userId: link.userId }],
			},
			columns: { id: true },
		})
		.sync();
}

export function stageSsoAccountLink(confirmation: LinkConfirmation, sessionToken: string) {
	return db.transaction(
		(tx) => {
			const { link } = confirmation;
			const now = new Date();
			if (!isLinkCurrent(tx, link, sessionToken, now)) return "SSO_LINK_UNAVAILABLE";
			if (hasConflictingLink(tx, confirmation)) return "SSO_LINK_ALREADY_LINKED";

			const [staged] = tx
				.update(verification)
				.set({ identifier: CONFIRMATION_IDENTIFIER, value: JSON.stringify(confirmation) })
				.where(
					and(
						eq(verification.id, link.id),
						eq(verification.identifier, INTENT_IDENTIFIER),
						eq(verification.value, link.userId),
						gt(verification.expiresAt, now),
					),
				)
				.returning({ id: verification.id })
				.all();

			return staged ? SSO_LINK_CONFIRMATION_REQUIRED : "SSO_LINK_UNAVAILABLE";
		},
		{ behavior: "immediate" },
	);
}

function readConfirmation(database: LinkDatabase, id: string, sessionToken: string, now: Date) {
	const row = database.query.verification
		.findFirst({
			where: { id, identifier: CONFIRMATION_IDENTIFIER, expiresAt: { gt: now } },
			columns: { value: true },
		})
		.sync();
	if (!row) return null;

	const result = confirmationSchema.safeParse(JSON.parse(row.value));
	if (!result.success || !isLinkCurrent(database, result.data.link, sessionToken, now)) return null;

	return result.data;
}

export function getSsoAccountLinkConfirmation(id: string, sessionToken: string) {
	const confirmation = readConfirmation(db, id, sessionToken, new Date());
	if (!confirmation) return null;

	const { link, providerEmail } = confirmation;

	return { providerId: link.providerId, issuer: link.providerIdentity.issuer, email: providerEmail };
}

export function confirmSsoAccountLink(id: string, sessionToken: string) {
	return db.transaction(
		(tx) => {
			const confirmation = readConfirmation(tx, id, sessionToken, new Date());
			if (!confirmation) return "unavailable";
			if (hasConflictingLink(tx, confirmation)) return "already-linked";

			const { link, accountId } = confirmation;
			tx.delete(verification).where(eq(verification.id, id)).run();
			tx.insert(account)
				.values({ id: Bun.randomUUIDv7(), providerId: link.providerId, accountId, userId: link.userId })
				.run();

			return "linked";
		},
		{ behavior: "immediate" },
	);
}
