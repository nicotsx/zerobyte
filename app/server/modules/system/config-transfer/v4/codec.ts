import { configTransferPayloadV4Schema, type ConfigTransferPayloadV4 } from "./payload";
import type { ConfigTransferModelV4 } from "./model";

export const decodeConfigTransferPayloadV4 = ({
	version: _version,
	...payload
}: ConfigTransferPayloadV4): ConfigTransferModelV4 => {
	return payload;
};

export const encodeConfigTransferPayloadV4 = (payload: ConfigTransferModelV4): ConfigTransferPayloadV4 => {
	return configTransferPayloadV4Schema.parse({ version: 4, ...payload });
};
