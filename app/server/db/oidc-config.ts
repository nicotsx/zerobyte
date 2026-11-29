import { safeJsonParse } from "@zerobyte/core/utils";
import { customType } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import { cryptoUtils } from "../utils/crypto";

const oidcConfigSchema = z.record(z.string(), z.unknown());

export function normalizeOidcConfig(value: unknown) {
	return oidcConfigSchema.parse(typeof value === "string" ? safeJsonParse<unknown>(value) : value);
}

export const oidcConfigColumn = customType<{ data: Record<string, unknown> | null; driverData: string | null }>({
	dataType: () => "text",
	toDriver: (value) =>
		value === null ? null : cryptoUtils.sealSecretSync(JSON.stringify(normalizeOidcConfig(value))),
	fromDriver: (value) => {
		if (value === null) return null;
		if (!cryptoUtils.isEncrypted(value)) throw new Error("Stored OIDC configuration is not encrypted");

		const plaintext = cryptoUtils.resolveSecretSync(value);
		return normalizeOidcConfig(safeJsonParse<unknown>(plaintext));
	},
});
