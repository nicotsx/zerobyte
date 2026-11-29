import { safeJsonParse } from "@zerobyte/core/utils";
import { z } from "zod";
import { sqlite } from "~/server/db/db";
import { normalizeOidcConfig } from "~/server/db/oidc-config";
import { cryptoUtils } from "~/server/utils/crypto";
import { toMessage } from "~/server/utils/errors";

const fieldEncryptedOidcConfigSchema = z.looseObject({
	clientSecret: z.strictObject({ ciphertext: z.string().refine(cryptoUtils.isEncrypted) }),
});

const encryptStoredOidcConfigs = () => {
	const select = sqlite.query<{ id: string; oidc_config: string }, []>(
		"SELECT id, oidc_config FROM sso_provider WHERE oidc_config IS NOT NULL",
	);
	const update = sqlite.query("UPDATE sso_provider SET oidc_config = ? WHERE id = ?");

	const secureDelete = sqlite.query<{ secure_delete: number }, []>("PRAGMA main.secure_delete").get()?.secure_delete;

	sqlite.run("PRAGMA main.secure_delete = ON");
	try {
		sqlite
			.transaction(() => {
				for (const { id, oidc_config: stored } of select.all()) {
					const plaintext = cryptoUtils.resolveSecretSync(stored);
					const config = normalizeOidcConfig(safeJsonParse<unknown>(plaintext));
					const fieldEncrypted = fieldEncryptedOidcConfigSchema.safeParse(config);
					if (fieldEncrypted.success) {
						config.clientSecret = cryptoUtils.resolveSecretSync(
							fieldEncrypted.data.clientSecret.ciphertext,
						);
					}

					const serialized = JSON.stringify(config);
					if (serialized === plaintext && cryptoUtils.isEncrypted(stored)) continue;

					update.run(cryptoUtils.sealSecretSync(serialized), id);
				}
			})
			.immediate();
	} finally {
		sqlite.run(`PRAGMA main.secure_delete = ${secureDelete ?? 0}`);
	}
};

const execute = async () => {
	try {
		encryptStoredOidcConfigs();
		return { success: true, errors: [] };
	} catch (error) {
		return { success: false, errors: [{ name: "sso_provider.oidc_config", error: toMessage(error) }] };
	}
};

export const v00010 = {
	execute,
	id: "00010-encrypt-oidc-configurations",
	type: "critical" as const,
};
