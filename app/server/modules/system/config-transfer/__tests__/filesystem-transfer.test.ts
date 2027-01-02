import { repositoryWithAccess } from "~/server/db/repository-access";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { config } from "~/server/core/config";
import { withContext } from "~/server/core/request-context";
import { backupsService } from "~/server/modules/backups/backups.service";
import { db } from "~/server/db/db";
import { agentsTable, backupSchedulesTable, volumesTable } from "~/server/db/schema";
import { cryptoUtils } from "~/server/utils/crypto";
import { generateShortId } from "~/server/utils/id";
import { syncProvisionedResources } from "~/server/modules/provisioning/provisioning";
import { getExecutionPlanner } from "~/server/execution/planner";
import { withLocalOnlyDeployment } from "~/test/helpers/deployment";
import { createTestSession } from "~/test/helpers/auth";
import { createPassphraseProtectedOrganizationConfigExport } from "../export";
import { decryptConfigTransferPayload } from "../envelope";
import { InvalidConfigTransferError } from "../errors";
import { importConfig } from "../import";
import { encodeCurrentConfigTransferPayload, parseConfigTransferPayload } from "../payload";
import { encryptPayload, fixturePassphrase, loadV3Payload, loadV4Payload } from "./config-transfer-test-helpers";
import { seedConfig } from "./config-transfer-fixture-test-helpers";

beforeEach(() => {
	config.webhookAllowedOrigins = ["https://example.com", "https://hooks.slack.example.test"];
	vi.spyOn(cryptoUtils, "sealSecret").mockImplementation(async (value) => `encv1:test:${value}`);
	vi.spyOn(cryptoUtils, "resolveSecret").mockImplementation(async (value) =>
		value.startsWith("encv1:test:") ? value.slice("encv1:test:".length) : value,
	);
});

afterEach(() => {
	config.webhookAllowedOrigins = [];
	vi.restoreAllMocks();
});

const loadV2Fixture = async () =>
	JSON.parse(
		await readFile(new URL("../../__fixtures__/config-transfer/v2-full.payload.json", import.meta.url), "utf8"),
	);

test("a machine reference named local cannot turn an agent repository into a server mirror", async () => {
	const session = await createTestSession();
	const fixture = await loadV3Payload();
	fixture.machines.push({ ref: "local", name: "Another machine" });
	fixture.repositories[1].machineRef = "local";
	fixture.repositories[1].config = fixture.repositories[2].config;
	await expect(
		importConfig(session.organizationId, session.user.id, await encryptPayload(fixture), fixturePassphrase),
	).rejects.toThrow(InvalidConfigTransferError);
});

test("imports filesystem ownership and schedules with safe remote reconnection defaults", async () => {
	const session = await createTestSession();
	const fixture = await loadV2Fixture();
	const result = await importConfig(
		session.organizationId,
		session.user.id,
		await encryptPayload(fixture),
		fixturePassphrase,
	);
	const machines = await db.query.agentsTable.findMany({ where: { organizationId: session.organizationId } });
	const volumes = await db.query.volumesTable.findMany({ where: { organizationId: session.organizationId } });
	const schedules = await db.query.backupSchedulesTable.findMany({
		where: { organizationId: session.organizationId },
	});
	const remote = volumes.find((volume) => volume.name === "Remote documents");
	const local = volumes.find((volume) => volume.name === "Local photos");

	expect(machines).toHaveLength(1);
	expect(machines[0]).toMatchObject({
		name: "Remote workstation",
		kind: "remote",
		status: "offline",
		credentialHash: null,
		credentialVersion: 0,
		enrollmentExpiresAt: null,
		capabilities: {},
	});
	expect(machines[0]?.revokedAt).toEqual(expect.any(Number));
	expect(remote).toMatchObject({
		agentId: machines[0]?.id,
		sourceKind: "filesystem",
		config: null,
		type: null,
		trustedRootId: "documents",
		relativePath: "projects",
	});
	expect(local).toMatchObject({
		agentId: "local",
		sourceKind: "filesystem",
		trustedRootId: "photos",
		relativePath: "",
	});
	expect(schedules.find((schedule) => schedule.name === "Filesystem backup 0")).toMatchObject({
		volumeId: remote?.id,
		enabled: false,
	});
	expect(schedules.find((schedule) => schedule.name === "Filesystem backup 1")).toMatchObject({
		volumeId: local?.id,
		enabled: false,
	});
	expect(result.warnings.join("\n")).toContain("Rotate its enrollment token and reconnect");
	expect(result.warnings).toContain(
		'Schedule "Filesystem backup 0" cannot run until its source or repository changes. Rclone repositories use configuration on this server and are unavailable to remote sources.',
	);
});

test("an imported schedule with an incompatible source can be paused but cannot be enabled", async () => {
	const { organizationId, user } = await createTestSession();
	const fixture = await loadV3Payload();
	await importConfig(organizationId, user.id, await encryptPayload(fixture), fixturePassphrase);
	const schedule = await db.query.backupSchedulesTable.findFirst({
		where: { organizationId, name: "Filesystem backup 0" },
	});
	if (!schedule) throw new Error("Missing imported schedule");

	await withContext({ organizationId }, async () => {
		await backupsService.setScheduleEnabled(schedule.id, false);
		await expect(backupsService.setScheduleEnabled(schedule.id, true)).rejects.toThrow(
			"unavailable to remote sources",
		);
	});

	expect(await db.query.backupSchedulesTable.findFirst({ where: { id: schedule.id } })).toMatchObject({
		enabled: false,
		timingRevision: schedule.timingRevision,
		nextBackupAt: schedule.nextBackupAt,
	});
});

test("recovers mixed configuration and the recovery key while remote execution is disabled", async () => {
	const { organizationId, user } = await createTestSession();
	const fixture = await loadV4Payload();
	const encrypted = await encryptPayload(fixture);
	const result = await withLocalOnlyDeployment(async () => {
		const imported = await importConfig(organizationId, user.id, encrypted, fixturePassphrase);
		const repository = await db.query.repositoriesTable.findFirst({
			...repositoryWithAccess,
			where: { organizationId, name: "Workstation Repository" },
		});
		expect.assert(repository);
		expect(getExecutionPlanner().repository(repository)).toMatchObject({ failure: { reason: "unsupported" } });
		return imported;
	});

	expect(result.warnings.join(" ")).toContain("imported offline without credentials");
	const exported = await createPassphraseProtectedOrganizationConfigExport(organizationId, fixturePassphrase);
	const recovered = parseConfigTransferPayload(
		JSON.parse(await decryptConfigTransferPayload(exported, fixturePassphrase)),
	);
	expect(recovered.resticPassword).toBe(fixture.resticPassword);
	expect(recovered.repositories.map((repo) => repo.name)).toContain("Fixture Primary Repository");
	const schedule = recovered.backupSchedules.find((job) => job.name === "Workstation Repository Backup");
	expect(schedule?.enabled).toBe(false);
	expect(recovered.backupScheduleMirrors).toContainEqual(expect.objectContaining({ scheduleRef: schedule?.ref }));
});

test("remaps all authorized machines without granting server access during import", async () => {
	const { organizationId, user } = await createTestSession();
	const fixture = await loadV4Payload();
	const result = await importConfig(organizationId, user.id, await encryptPayload(fixture), fixturePassphrase);
	const machines = await db.query.agentsTable.findMany({ where: { organizationId } });
	const repository = await db.query.repositoriesTable.findFirst({
		...repositoryWithAccess,
		where: { organizationId, type: "s3" },
	});
	expect(machines).toHaveLength(2);
	expect(repository?.allowedAgentIds.toSorted()).toEqual(machines.map((machine) => machine.id).toSorted());
	expect(result.warnings.join(" ")).toContain("Reconnect an authorized machine");
	const exported = await createPassphraseProtectedOrganizationConfigExport(organizationId, fixturePassphrase);
	const payload = parseConfigTransferPayload(
		JSON.parse(await decryptConfigTransferPayload(exported, fixturePassphrase)),
	);
	expect(payload.repositories.find((repo) => repo.config.backend === "s3")?.allowedMachineRefs.toSorted()).toEqual(
		payload.machines.map((machine) => machine.ref).toSorted(),
	);
});

test.each([true, false])("recovers disjoint mirror grants without extending access (enabled=%s)", async (enabled) => {
	const { organizationId, user } = await createTestSession();
	const fixture = parseConfigTransferPayload(await loadV4Payload());
	const mirror = fixture.backupScheduleMirrors.find((row) => row.scheduleRef === "schedule:agent")!;
	mirror.enabled = enabled;
	const destination = fixture.repositories.find((repo) => repo.ref === mirror.repositoryRef)!;
	destination.allowedMachineRefs = ["machine:2"];

	const encrypted = await encryptPayload(encodeCurrentConfigTransferPayload(fixture));
	const result = await importConfig(organizationId, user.id, encrypted, fixturePassphrase);
	expect(result.warnings).toContainEqual(
		expect.stringMatching(
			/Workstation Repository Backup.*Fixture Regional S3 Repository.*No machine has access to both repositories/,
		),
	);
	const exported = await createPassphraseProtectedOrganizationConfigExport(organizationId, fixturePassphrase);
	const payload = parseConfigTransferPayload(
		JSON.parse(await decryptConfigTransferPayload(exported, fixturePassphrase)),
	);
	const schedule = payload.backupSchedules.find((job) => job.name === "Workstation Repository Backup")!;
	const stored = payload.repositories.find((repo) => repo.name === destination.name)!;
	expect(schedule.enabled).toBe(false);
	expect(stored.allowedMachineRefs).toEqual([
		payload.machines.find((machine) => machine.name === "Cloud agent")?.ref,
	]);
	expect(payload.backupScheduleMirrors).toContainEqual({
		scheduleRef: schedule.ref,
		repositoryRef: stored.ref,
		enabled,
	});
	expect(payload.backupSchedules).toContainEqual(expect.objectContaining({ name: "Fixture Nightly Backup" }));
});

test("round-trips agent repository ownership, mirror assignments and S3 signing regions", async () => {
	const session = await createTestSession();
	const fixture = await loadV3Payload();
	const result = await importConfig(
		session.organizationId,
		session.user.id,
		await encryptPayload(fixture),
		fixturePassphrase,
	);
	const machines = await db.query.agentsTable.findMany({ where: { organizationId: session.organizationId } });
	const repositories = await db.query.repositoriesTable.findMany({
		where: { organizationId: session.organizationId },
	});
	const schedules = await db.query.backupSchedulesTable.findMany({
		where: { organizationId: session.organizationId },
	});
	const workstation = repositories.find((repository) => repository.name === "Workstation Repository");

	expect(machines).toHaveLength(1);
	expect(workstation).toMatchObject({ agentId: machines[0]?.id, type: "local" });
	expect(repositories.find((repository) => repository.name === "Fixture Primary Repository")?.agentId).toBe("local");
	expect(schedules.find((schedule) => schedule.name === "Workstation Repository Backup")).toMatchObject({
		repositoryId: workstation?.id,
		enabled: false,
	});
	expect(result.warnings).toContain(
		'Repository "Workstation Repository" uses path "restic/workstation" in location "files-1". Verify that this repository exists on machine "Remote workstation" before using it.',
	);
	expect(result.warnings).toContain(
		'Disabled schedule "Workstation Repository Backup" because it references volume "Remote documents" and repository "Workstation Repository". Re-enable it after reviewing those imported resources on this server.',
	);

	const exported = await createPassphraseProtectedOrganizationConfigExport(session.organizationId, fixturePassphrase);
	const payload = parseConfigTransferPayload(
		JSON.parse(await decryptConfigTransferPayload(exported, fixturePassphrase)),
	);

	const storedS3 = repositories.find((repository) => repository.name === "Fixture Regional S3 Repository");
	const exportedS3 = payload.repositories.find((repository) => repository.name === "Fixture Regional S3 Repository");

	expect(storedS3?.config).toMatchObject({ backend: "s3", region: "eu-central-1" });
	expect(exportedS3?.config).toMatchObject({ backend: "s3", region: "eu-central-1" });

	const primary = payload.repositories.find((repo) => repo.name === "Workstation Repository");
	const schedule = payload.backupSchedules.find((job) => job.name === "Workstation Repository Backup");
	expect(primary?.allowedMachineRefs).toEqual([payload.machines[0]?.ref]);
	expect(exportedS3?.allowedMachineRefs).toEqual([null, payload.machines[0]?.ref]);
	expect(schedule).toMatchObject({ repositoryRef: primary?.ref, enabled: false });
	expect(payload.backupScheduleMirrors).toContainEqual({
		scheduleRef: schedule?.ref,
		repositoryRef: exportedS3?.ref,
		enabled: true,
	});
	expect(
		payload.repositories.find((repository) => repository.name === "Fixture Primary Repository")?.allowedMachineRefs,
	).toEqual([null]);
});

test("exports mixed sources without remote credentials, capabilities or absolute root paths", async () => {
	const session = await createTestSession();
	const { schedule } = await seedConfig(session.organizationId);
	const remoteId = crypto.randomUUID();

	await db.insert(agentsTable).values({
		id: remoteId,
		organizationId: session.organizationId,
		name: "Workstation",
		kind: "remote",
		status: "online",
		credentialHash: "private-credential",
		capabilities: {
			trustedRoots: [{ id: "documents", label: "Documents", canBackup: true }],
			configuredPath: "/private/remote/root",
		},
	});
	const [source] = await db
		.insert(volumesTable)
		.values({
			shortId: generateShortId(),
			name: "Remote source",
			organizationId: session.organizationId,
			sourceKind: "filesystem",
			agentId: remoteId,
			trustedRootId: "documents",
			relativePath: "work",
			config: null,
			type: null,
		})
		.returning();
	await db.update(backupSchedulesTable).set({ volumeId: source.id }).where(eq(backupSchedulesTable.id, schedule.id));

	const encrypted = await createPassphraseProtectedOrganizationConfigExport(
		session.organizationId,
		fixturePassphrase,
	);
	const plaintext = await decryptConfigTransferPayload(encrypted, fixturePassphrase);
	const payload = parseConfigTransferPayload(JSON.parse(plaintext));
	const remote = payload.volumes.find((volume) => volume.name === "Remote source");

	expect(payload.volumes).toHaveLength(2);
	expect(payload.machines).toEqual([{ ref: "machine:1", name: "Workstation" }]);
	expect(payload.volumes.find((volume) => volume.name === "Parity Volume")?.machineRef).toBeNull();
	expect(remote).toMatchObject({
		sourceKind: "agent-filesystem",
		trustedRootId: "documents",
		relativePath: "work",
		machineRef: payload.machines[0]?.ref,
	});
	expect(payload.backupSchedules[0]?.volumeRef).toBe(remote?.ref);
	for (const secret of [remoteId, "private-credential", "/private/remote/root", "capabilities", "credentialHash"]) {
		expect(plaintext).not.toContain(secret);
	}
});

test("recovers provisioned sources with missing owners as shared portable offline machines", async () => {
	const session = await createTestSession();
	const otherSession = await createTestSession();
	const { schedule } = await seedConfig(session.organizationId);
	const unrelatedOwnerId = crypto.randomUUID();
	const sources = [
		{
			id: "documents",
			name: "Documents",
			agentId: "not-enrolled",
			trustedRootId: "documents",
			relativePath: "work",
		},
		{ id: "photos", name: "Photos", agentId: "not-enrolled", trustedRootId: "photos", relativePath: "family" },
		{ id: "archive", name: "Archive", agentId: unrelatedOwnerId, trustedRootId: "archive", relativePath: "" },
	].map((source) => ({ ...source, organizationId: session.organizationId, sourceKind: "filesystem" }));
	const tempDir = await mkdtemp(join(tmpdir(), "zerobyte-transfer-provisioning-"));
	const provisioningPath = join(tempDir, "provisioning.json");

	await db.insert(agentsTable).values({
		id: unrelatedOwnerId,
		organizationId: otherSession.organizationId,
		name: "Private unrelated machine",
		kind: "remote",
		credentialHash: "unrelated-credential",
		capabilities: {
			trustedRoots: [{ id: "archive", label: "Archive", canBackup: true }],
			configuredPath: "/private/unrelated/root",
		},
	});

	try {
		await writeFile(provisioningPath, JSON.stringify({ volumes: sources }));
		await syncProvisionedResources(provisioningPath);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}

	const provisioned = await db.query.volumesTable.findMany({ where: { organizationId: session.organizationId } });
	const documents = provisioned.find((volume) => volume.name === "Documents");
	if (!documents) throw new Error("Provisioned documents source not found");

	expect(documents).toMatchObject({ agentId: "not-enrolled", sourceKind: "filesystem" });
	expect(await db.query.agentsTable.findMany({ where: { organizationId: session.organizationId } })).toEqual([]);

	await db
		.update(backupSchedulesTable)
		.set({ volumeId: documents.id })
		.where(eq(backupSchedulesTable.id, schedule.id));

	const encrypted = await createPassphraseProtectedOrganizationConfigExport(
		session.organizationId,
		fixturePassphrase,
	);
	const plaintext = await decryptConfigTransferPayload(encrypted, fixturePassphrase);
	const payload = parseConfigTransferPayload(JSON.parse(plaintext));
	const exportedDocuments = payload.volumes.find((volume) => volume.name === "Documents");
	const exportedPhotos = payload.volumes.find((volume) => volume.name === "Photos");
	const exportedArchive = payload.volumes.find((volume) => volume.name === "Archive");
	const documentsMachine = payload.machines.find((machine) => machine.ref === exportedDocuments?.machineRef);
	const archiveMachine = payload.machines.find((machine) => machine.ref === exportedArchive?.machineRef);

	expect(payload.machines).toEqual([
		{ ref: "machine:1", name: "Missing machine 1" },
		{ ref: "machine:2", name: "Missing machine 2" },
	]);
	expect(documentsMachine).toBeDefined();
	expect(archiveMachine).toBeDefined();
	expect(exportedPhotos?.machineRef).toBe(exportedDocuments?.machineRef);
	expect(exportedArchive?.machineRef).not.toBe(exportedDocuments?.machineRef);
	expect(payload.backupSchedules[0]?.volumeRef).toBe(exportedDocuments?.ref);
	for (const privateValue of [
		"not-enrolled",
		unrelatedOwnerId,
		"Private unrelated machine",
		"unrelated-credential",
		"/private/unrelated/root",
	]) {
		expect(plaintext).not.toContain(privateValue);
	}

	const recoverySession = await createTestSession();
	const result = await importConfig(
		recoverySession.organizationId,
		recoverySession.user.id,
		encrypted,
		fixturePassphrase,
	);
	const machines = await db.query.agentsTable.findMany({ where: { organizationId: recoverySession.organizationId } });
	const recoveredSources = await db.query.volumesTable.findMany({
		where: { organizationId: recoverySession.organizationId },
	});
	const recoveredDocuments = recoveredSources.find((volume) => volume.name === "Documents");
	const recoveredPhotos = recoveredSources.find((volume) => volume.name === "Photos");
	const recoveredArchive = recoveredSources.find((volume) => volume.name === "Archive");
	const recoveredSchedules = await db.query.backupSchedulesTable.findMany({
		where: { organizationId: recoverySession.organizationId },
	});

	expect(machines).toHaveLength(2);
	for (const machine of machines) {
		expect(machine).toMatchObject({
			kind: "remote",
			status: "offline",
			credentialHash: null,
			credentialVersion: 0,
			enrollmentExpiresAt: null,
			capabilities: {},
		});
		expect(machine.revokedAt).toEqual(expect.any(Number));
		expect(["not-enrolled", unrelatedOwnerId]).not.toContain(machine.id);
	}
	for (const source of sources) {
		expect(recoveredSources.find((volume) => volume.name === source.name)).toMatchObject({
			sourceKind: "filesystem",
			trustedRootId: source.trustedRootId,
			relativePath: source.relativePath,
			config: null,
			type: null,
		});
	}
	expect(recoveredDocuments?.agentId).toBe(machines.find((machine) => machine.name === documentsMachine?.name)?.id);
	expect(recoveredPhotos?.agentId).toBe(recoveredDocuments?.agentId);
	expect(recoveredArchive?.agentId).toBe(machines.find((machine) => machine.name === archiveMachine?.name)?.id);
	expect(recoveredSchedules[0]).toMatchObject({
		name: schedule.name,
		volumeId: recoveredDocuments?.id,
		enabled: false,
	});
	expect(result.warnings).toContain(
		'Machine "Missing machine 1" was imported offline without credentials. Rotate its enrollment token and reconnect it before using its sources and repositories.',
	);
	expect(result.warnings).toContain(
		'Source "Documents" requires review of trusted root "documents" on its machine before using it.',
	);
});

test.each(["/absolute", "../outside", "nested/../outside", "C:\\private", "C:/private", "bad\0path"])(
	"rejects nonportable filesystem path %s",
	async (relativePath) => {
		const fixture = await loadV2Fixture();
		fixture.volumes[1].relativePath = relativePath;

		expect(() => parseConfigTransferPayload(fixture)).toThrow();
	},
);

test("rejects dangling and duplicated machine references", async () => {
	const fixture = await loadV2Fixture();
	fixture.volumes[1].machineRef = "machine:missing";
	expect(() => parseConfigTransferPayload(fixture)).toThrow("Unknown machine reference");

	fixture.volumes[1].machineRef = "machine:1";
	fixture.machines.push({ ...fixture.machines[0] });
	expect(() => parseConfigTransferPayload(fixture)).toThrow("Duplicate machine reference");
});

test.each(["credentialHash", "capabilities", "id"])(
	"rejects machine identity field %s on the portable wire",
	async (field) => {
		const fixture = await loadV2Fixture();
		fixture.machines[0][field] = "private-machine-state";

		expect(() => parseConfigTransferPayload(fixture)).toThrow();
	},
);

test("rejects absolute paths masquerading as trusted root identifiers", async () => {
	const fixture = await loadV2Fixture();
	fixture.volumes[1].trustedRootId = "/private/remote/root";

	expect(() => parseConfigTransferPayload(fixture)).toThrow();
});
