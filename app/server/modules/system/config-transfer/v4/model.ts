import type { ConfigTransferPayloadV4 } from "./payload";

export type ConfigTransferModelV4 = Omit<ConfigTransferPayloadV4, "version">;
