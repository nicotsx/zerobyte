import { z } from "zod";
import { decodeConfigTransferPayloadV1 } from "./v1/codec";
import { UnsupportedConfigTransferVersionError } from "./errors";
import { validateConfigTransferGraph } from "./graph";
import type { ConfigTransferModel } from "./model";
import { configTransferPayloadV1Schema } from "./v1/payload";
import { decodeConfigTransferPayloadV2 } from "./v2/codec";
import { configTransferPayloadV2Schema } from "./v2/payload";
import { migrateConfigTransferV1ToV2 } from "./v2/migrate-v1";
import { decodeConfigTransferPayloadV3 } from "./v3/codec";
import { configTransferPayloadV3Schema } from "./v3/payload";
import { migrateConfigTransferV2ToV3 } from "./v3/migrate-v2";
import { decodeConfigTransferPayloadV4, encodeConfigTransferPayloadV4 } from "./v4/codec";
import { configTransferPayloadV4Schema, type ConfigTransferPayloadV4 } from "./v4/payload";
import { migrateConfigTransferV3ToV4 } from "./v4/migrate-v3";

const configTransferVersionSchema = z.object({ version: z.number().int().positive().safe() });

export const CURRENT_CONFIG_TRANSFER_PAYLOAD_VERSION = 4;

export const encodeCurrentConfigTransferPayload = (payload: ConfigTransferModel): ConfigTransferPayloadV4 => {
	return encodeConfigTransferPayloadV4(validateConfigTransferGraph(payload));
};

export const parseConfigTransferPayload = (raw: unknown): ConfigTransferModel => {
	const { version } = configTransferVersionSchema.parse(raw);

	switch (version) {
		case 1: {
			const v1 = decodeConfigTransferPayloadV1(configTransferPayloadV1Schema.parse(raw));
			const v2 = migrateConfigTransferV1ToV2(v1);
			return validateConfigTransferGraph(migrateConfigTransferV3ToV4(migrateConfigTransferV2ToV3(v2)));
		}
		case 2: {
			const v2 = decodeConfigTransferPayloadV2(configTransferPayloadV2Schema.parse(raw));
			return validateConfigTransferGraph(migrateConfigTransferV3ToV4(migrateConfigTransferV2ToV3(v2)));
		}
		case 3: {
			const v3 = decodeConfigTransferPayloadV3(configTransferPayloadV3Schema.parse(raw));
			return validateConfigTransferGraph(migrateConfigTransferV3ToV4(v3));
		}
		case 4:
			return validateConfigTransferGraph(decodeConfigTransferPayloadV4(configTransferPayloadV4Schema.parse(raw)));
		default:
			throw new UnsupportedConfigTransferVersionError(version, CURRENT_CONFIG_TRANSFER_PAYLOAD_VERSION);
	}
};
