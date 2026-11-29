import { and, eq, isNotNull, ne, type SQL } from "drizzle-orm";
import { PASSWORD_LOGIN_DISABLED_KEY } from "~/server/core/constants";
import { db } from "~/server/db/db";
import { account, member, passkey, ssoProvider } from "~/server/db/schema";
import { serverHasRuntimeFeature } from "~/server/lib/permission-service";

type AuthDatabase = Pick<typeof db, "query" | "select">;

export function readPasswordLoginDisabled(database: AuthDatabase = db) {
	const setting = database.query.appMetadataTable
		.findFirst({
			where: { key: PASSWORD_LOGIN_DISABLED_KEY },
			columns: { value: true },
		})
		.sync();

	return setting?.value === "true";
}

export function hasRemainingSignInMethod(database: AuthDatabase, userId: string, remainingAccounts: SQL) {
	const remaining = and(eq(account.userId, userId), remainingAccounts);
	if (serverHasRuntimeFeature("passwordAuthentication") && !readPasswordLoginDisabled(database)) {
		const password = database
			.select({ password: account.password })
			.from(account)
			.where(and(remaining, eq(account.providerId, "credential"), eq(account.accountId, userId)))
			.get();
		if (password?.password) return true;
	}

	const registeredPasskey = database.select({ id: passkey.id }).from(passkey).where(eq(passkey.userId, userId)).get();
	if (registeredPasskey) return true;

	if (!serverHasRuntimeFeature("ssoManagement")) return false;

	const linkedProvider = database
		.select({ id: account.id })
		.from(account)
		.innerJoin(ssoProvider, eq(account.providerId, ssoProvider.providerId))
		.innerJoin(member, and(eq(member.organizationId, ssoProvider.organizationId), eq(member.userId, userId)))
		.where(and(remaining, ne(account.providerId, "credential"), isNotNull(ssoProvider.oidcConfig)))
		.get();

	return Boolean(linkedProvider);
}
