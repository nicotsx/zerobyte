import { cryptoUtils } from "../utils/crypto";
import { db } from "../db/db";

export const repositorySecrets = {
	resolveSecret: cryptoUtils.resolveSecret,
	getOrganizationResticPassword: async (organizationId: string) => {
		const secrets = await db.query.organizationSecretsTable.findFirst({
			where: { organizationId },
		});

		if (!secrets) {
			throw new Error(`Restic password not configured for organization ${organizationId}`);
		}

		return secrets.resticPassword;
	},
};
