import type { BackendConfig } from "@zerobyte/contracts/volumes";
import { InternalServerError } from "http-errors-enhanced";
import type { db } from "~/server/db/db";
import { volumesTable, type VolumeInsert } from "~/server/db/schema";
import { LOCAL_AGENT_ID } from "../agents/constants";

type SourceConfiguration =
	| { sourceKind: "filesystem"; agentId: string; trustedRootId: string; relativePath: string }
	| { sourceKind: "managed"; config: BackendConfig };

export const volumeSourceFields = (source: SourceConfiguration) => {
	if (source.sourceKind === "filesystem") {
		const { agentId, trustedRootId, relativePath } = source;
		return { sourceKind: source.sourceKind, type: null, config: null, agentId, trustedRootId, relativePath };
	}
	return {
		sourceKind: source.sourceKind,
		type: source.config.backend,
		config: source.config,
		agentId: LOCAL_AGENT_ID,
		trustedRootId: null,
		relativePath: null,
	};
};

export const insertVolume = (
	writer: Pick<typeof db, "insert">,
	values: Pick<
		VolumeInsert,
		"shortId" | "name" | "organizationId" | "autoRemount" | "provisioningId" | "status" | "updatedAt"
	> &
		ReturnType<typeof volumeSourceFields>,
) => {
	const row = writer.insert(volumesTable).values(values).returning().get();
	if (!row) throw new InternalServerError("Failed to create volume");
	return row;
};
