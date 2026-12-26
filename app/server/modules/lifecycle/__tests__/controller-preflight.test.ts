import { eq, inArray } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { db } from "~/server/db/db";
import { agentsTable, appMetadataTable, backupSchedulesTable } from "~/server/db/schema";
import { createTestBackupSchedule } from "~/test/helpers/backup";
import { createTestBackupScheduleMirror } from "~/test/helpers/backup-mirror";
import { controllerPolicy } from "~/test/helpers/execution-planner";
import { createTestOrganization } from "~/test/helpers/organization";
import { createTestRepository } from "~/test/helpers/repository";
import { createUser } from "~/test/helpers/user-org";
import { createTestVolume } from "~/test/helpers/volume";
import { checkControllerDeployment, prepareControllerDatabase } from "../controller-preflight";
import { runMigrations } from "../migrations";
import { v00001 } from "../migrations/00001-retag-snapshots";
import { v00003 } from "../migrations/00003-assign-organization";

test("fresh controllers checkpoint historical migrations and reject pending local work before any upgrade runs", async () => {
	const retag = vi.spyOn(v00001, "execute");
	const assign = vi.spyOn(v00003, "execute");
	try {
		await prepareControllerDatabase(controllerPolicy);
		const keys = [
			"00001-retag-snapshots",
			"00002-isolate-restic-passwords",
			v00003.id,
			"00011-cleanup-restic-workspaces",
			"00012-backfill-repository-access",
		].map((id) => "migration:" + id);
		const checkpoints = () => db.query.appMetadataTable.findMany({ where: { key: { in: keys } } });
		expect(await checkpoints()).toHaveLength(keys.length);
		await createUser("upgrade@example.test");
		await db.delete(appMetadataTable).where(eq(appMetadataTable.key, "migration:" + v00003.id));
		await runMigrations("controller");
		expect(assign).toHaveBeenCalledOnce();
		expect(await checkpoints()).toHaveLength(keys.length);
		assign.mockClear();

		await db.delete(appMetadataTable).where(inArray(appMetadataTable.key, keys));
		await expect(runMigrations("controller")).rejects.toThrow(/standard mode.*00001.*00002.*00011.*00012/);
		expect(await checkpoints()).toHaveLength(0);
		expect(retag).not.toHaveBeenCalled();
		expect(assign).not.toHaveBeenCalled();
	} finally {
		retag.mockRestore();
		assign.mockRestore();
	}
});

test("deployment validation accepts offline and imported machines, then reports every incompatible placement", async () => {
	const { id: organizationId } = await createTestOrganization({ name: "Homelab" });
	const foreign = await createTestOrganization({ id: "other" });
	await db.insert(agentsTable).values([
		{ organizationId, id: "nas", name: "NAS", kind: "remote" },
		{ organizationId, id: "laptop", name: "Laptop", kind: "remote", revokedAt: Date.now() },
		{ organizationId: foreign.id, id: "foreign", name: "Foreign", kind: "remote" },
	]);
	const folder = (name: string, agentId: string) =>
		createTestVolume({
			name,
			agentId,
			sourceKind: "filesystem",
			type: null,
			config: null,
			trustedRootId: "home",
			relativePath: "",
		});
	const volume = await folder("Documents", "nas");
	const repository = await createTestRepository({ name: "Primary", type: "rest", allowedAgentIds: ["local", "nas"] });
	const schedule = await createTestBackupSchedule({
		name: "Nightly",
		volumeId: volume.id,
		repositoryId: repository.id,
		customResticParams: ["--ignore-inode"],
		enabled: false,
	});
	const mirror = await createTestRepository({
		type: "s3",
		name: "Mirror copy",
		allowedAgentIds: ["local", "laptop"],
	});
	await createTestRepository({ agentId: "nas", name: "Remote disk" });
	const offsite = await createTestRepository({ name: "Offsite", type: "s3", allowedAgentIds: ["local", "nas"] });
	await createTestBackupScheduleMirror(schedule.id, offsite.id, { enabled: false });
	expect(() => checkControllerDeployment(controllerPolicy)).not.toThrow();

	await db
		.update(backupSchedulesTable)
		.set({ customResticParams: ["--pack-size 64"] })
		.where(eq(backupSchedulesTable.id, schedule.id));

	await createTestBackupScheduleMirror(schedule.id, mirror.id, { enabled: false });
	await createTestBackupSchedule({ name: "Disabled job", enabled: false, volumeId: volume.id });
	await folder("Missing machine", "missing");
	await folder("Server files", "local");
	await createTestVolume({ name: "Managed volume" });
	await createTestRepository({ type: "rest", name: "Server only" });
	await createTestRepository({ type: "rclone", name: "Drive" });
	await createTestRepository({ agentId: "foreign", name: "Wrong organization" });
	await createTestRepository({ type: "rest", name: "Wrong grant", allowedAgentIds: ["nas", "foreign"] });
	try {
		checkControllerDeployment(controllerPolicy);
	} catch (error) {
		expect(error).toBeInstanceOf(Error);
		for (const expected of [
			"Homelab",
			"Missing machine",
			"Server files",
			"Managed volume",
			"Server only",
			"Drive",
			"Wrong organization",
			"Wrong grant",
			"Disabled job",
			"Mirror copy",
			'Mirror "Offsite" of schedule "Nightly": Custom Restic copy options',
			'Grant the same remote machine access to both "Primary" and "Mirror copy".',
			"standard mode",
		])
			expect(String(error)).toContain(expected);
		return;
	}
	throw new Error("Expected preflight to reject incompatible resources");
});
