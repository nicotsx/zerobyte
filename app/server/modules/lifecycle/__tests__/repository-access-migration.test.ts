import { repositoryWithAccess, replaceRepositoryAccess } from "~/server/db/repository-access";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { db } from "~/server/db/db";
import { agentsTable, appMetadataTable } from "~/server/db/schema";
import { createTestOrganization } from "~/test/helpers/organization";
import { createTestRepository } from "~/test/helpers/repository";
import { runMigrations } from "../migrations";
import { v00012 } from "../migrations/00012-backfill-repository-access";

test("backfills only legacy repositories with enrolled machines in the same organization", async () => {
	await runMigrations();
	const key = `migration:${v00012.id}`;
	await db.delete(appMetadataTable).where(eq(appMetadataTable.key, key));

	const { id: organizationId } = await createTestOrganization();
	const other = await createTestOrganization({ id: "other" });
	const remote = { organizationId, kind: "remote" } as const;
	await db.insert(agentsTable).values([
		{ ...remote, id: "nas", name: "NAS" },
		{ ...remote, id: "laptop", name: "Laptop" },
		{ ...remote, id: "revoked", name: "Revoked", revokedAt: Date.now() },
		{ ...remote, id: "pending", name: "Pending", enrollmentExpiresAt: Date.now() + 10000 },
		{ ...remote, id: "foreign", name: "Foreign", organizationId: other.id },
	]);

	const cloud = await createTestRepository({
		type: "s3",
		agentId: "nas",
		allowedAgentIds: [],
		updatedAt: 1234,
	});
	const foreign = await createTestRepository({ type: "rest", organizationId: other.id, allowedAgentIds: [] });
	const disk = await createTestRepository({ agentId: "nas", allowedAgentIds: [] });
	const drive = await createTestRepository({ type: "rclone", allowedAgentIds: [] });
	const restricted = await createTestRepository({ type: "s3", allowedAgentIds: ["local"] });
	const read = (id: string) => db.query.repositoriesTable.findFirst({ ...repositoryWithAccess, where: { id } });

	await runMigrations();

	expect(await db.query.appMetadataTable.findFirst({ where: { key } })).toBeDefined();
	const updated = await read(cloud.id);
	expect(updated?.allowedAgentIds.sort()).toEqual(["laptop", "local", "nas"]);
	expect(updated).toMatchObject({ agentId: "local", updatedAt: 1234 });
	expect((await read(foreign.id))?.allowedAgentIds.toSorted()).toEqual(["foreign", "local"]);
	expect(await read(disk.id)).toMatchObject({ agentId: "nas", allowedAgentIds: [] });
	expect((await read(drive.id))?.allowedAgentIds).toEqual([]);
	expect((await read(restricted.id))?.allowedAgentIds).toEqual(["local"]);

	db.transaction((tx) => replaceRepositoryAccess(tx, cloud, ["nas"]));
	await db.insert(agentsTable).values({ ...remote, id: "new", name: "New" });
	await runMigrations();
	expect((await read(cloud.id))?.allowedAgentIds).toEqual(["nas"]);

	expect(await v00012.execute()).toEqual({ success: true, errors: [] });
	expect((await read(cloud.id))?.allowedAgentIds).toEqual(["nas"]);
});
