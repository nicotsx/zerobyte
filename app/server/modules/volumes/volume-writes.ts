import { and, eq } from "drizzle-orm";
import { generateShortId } from "~/server/utils/id";
import type { BackendConfig } from "@zerobyte/contracts/volumes";
import { InternalServerError } from "http-errors-enhanced";
import type { db } from "~/server/db/db";
import { volumesTable, type VolumeRow, type VolumeInsert } from "~/server/db/schema";
import { LOCAL_AGENT_ID } from "../agents/constants";

type SourceConfiguration =
	| { sourceKind: "filesystem"; agentId: string; trustedRootId: string; relativePath: string }
	| { sourceKind: "managed"; config: BackendConfig; backend?: BackendConfig["backend"] };

export const volumeSourceFields = (source: SourceConfiguration) => {
	if (source.sourceKind === "filesystem") {
		const { agentId, trustedRootId, relativePath } = source;
		return { sourceKind: source.sourceKind, type: null, config: null, agentId, trustedRootId, relativePath };
	}
	return {
		sourceKind: source.sourceKind,
		type: source.backend ?? source.config.backend,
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

type ProvisionedVolumeValues = ReturnType<typeof volumeSourceFields> & {
	name: string;
	organizationId: string;
	autoRemount: boolean;
};

export const saveProvisionedVolume = (
	writer: Pick<typeof db, "update" | "insert">,
	provisioningId: string,
	existing: VolumeRow | undefined,
	values: ProvisionedVolumeValues,
) => {
	let status: VolumeRow["status"] = "mounted";
	if (values.sourceKind === "managed") {
		status = existing?.sourceKind === "managed" ? existing.status : values.autoRemount ? "mounted" : "unmounted";
	}
	const fields = { ...values, updatedAt: Date.now(), status };
	if (!existing) {
		insertVolume(writer, { ...fields, shortId: generateShortId(), provisioningId });
		return;
	}
	writer
		.update(volumesTable)
		.set(fields)
		.where(and(eq(volumesTable.id, existing.id), eq(volumesTable.organizationId, values.organizationId)))
		.run();
};

export const deleteProvisionedVolume = (
	writer: Pick<typeof db, "delete">,
	organizationId: string,
	provisioningId: string,
) =>
	writer
		.delete(volumesTable)
		.where(and(eq(volumesTable.organizationId, organizationId), eq(volumesTable.provisioningId, provisioningId)))
		.run();
