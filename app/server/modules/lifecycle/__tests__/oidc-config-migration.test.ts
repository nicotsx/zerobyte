import { inArray } from "drizzle-orm";
import { expect, test } from "vitest";
import { db, sqlite } from "~/server/db/db";
import { appMetadataTable, organization, ssoProvider } from "~/server/db/schema";
import { runMigrations } from "../migrations";

test("runs pending migrations for an existing OIDC provider even without users", async () => {
	const organizationId = Bun.randomUUIDv7();
	const providerId = "legacy-provider";
	const legacyConfig = { clientId: "legacy-client", clientSecret: "legacy-secret" };
	const oidcCheckpoint = "migration:00010-encrypt-oidc-configurations";

	await runMigrations();
	await db
		.delete(appMetadataTable)
		.where(inArray(appMetadataTable.key, ["migration:00009-separate-organization-secrets", oidcCheckpoint]));

	await db.insert(organization).values({
		id: organizationId,
		name: "Legacy Organization",
		slug: "legacy-organization",
		createdAt: new Date(),
		metadata: { resticPassword: "sealed-recovery-secret" },
	});
	await db.insert(ssoProvider).values({
		id: Bun.randomUUIDv7(),
		providerId,
		organizationId,
		issuer: "https://issuer.example.com",
		domain: "example.com",
	});
	sqlite.run("UPDATE sso_provider SET oidc_config = ? WHERE provider_id = ?", [
		JSON.stringify(legacyConfig),
		providerId,
	]);

	await runMigrations();

	const stored = sqlite
		.query<{ oidc_config: string }, [string]>("SELECT oidc_config FROM sso_provider WHERE provider_id = ?")
		.get(providerId);
	expect(stored?.oidc_config).toMatch(/^encv1:/);
	expect(stored?.oidc_config).not.toContain(legacyConfig.clientId);
	expect(stored?.oidc_config).not.toContain(legacyConfig.clientSecret);
	expect(await db.query.ssoProvider.findFirst({ where: { providerId } })).toMatchObject({ oidcConfig: legacyConfig });

	const organizationSecrets = await db.query.organizationSecretsTable.findFirst({ where: { organizationId } });
	expect(organizationSecrets?.resticPassword).toBe("sealed-recovery-secret");
	expect(await db.query.appMetadataTable.findFirst({ where: { key: oidcCheckpoint } })).toBeDefined();
});
