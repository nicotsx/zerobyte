import type { RepositoryConfig } from "@zerobyte/core/restic";
import { expect, test, vi } from "vitest";
import { backupsService } from "../backups.service";
import { withContext } from "~/server/core/request-context";
import * as backendCompatibility from "~/server/utils/backend-compatibility";
import { cryptoUtils } from "~/server/utils/crypto";
import { createTestBackupSchedule } from "~/test/helpers/backup";
import { TEST_ORG_ID } from "~/test/helpers/organization";
import { createTestRepository } from "~/test/helpers/repository";
import { createTestVolume } from "~/test/helpers/volume";

vi.unmock("~/server/utils/crypto");

const setupMachineChange = async () => {
	const volume = await createTestVolume({
		agentId: "nas",
		sourceKind: "filesystem",
		type: null,
		trustedRootId: "files",
		relativePath: "",
		config: null,
	});
	const primary = await createTestRepository({
		type: "rest",
		config: { backend: "rest", url: "https://archive.test" },
	});
	const mirror = await createTestRepository();
	const disk = await createTestRepository({
		agentId: "nas",
		config: { backend: "local", trustedRootId: "disk", path: "snapshots" },
	});
	const schedule = await createTestBackupSchedule({ volumeId: volume.id, repositoryId: primary.id });
	const changePrimary = () =>
		backupsService.updateSchedule(schedule.id, {
			repositoryId: disk.shortId,
			cronExpression: schedule.cronExpression,
			enabled: true,
			retryDelay: 0,
			maxRetries: 0,
		});
	const addMirror = () =>
		backupsService.updateMirrors(schedule.shortId, {
			mirrors: [{ repositoryId: mirror.shortId, enabled: true }],
		});
	return { schedule, changePrimary, addMirror };
};

test("requires removing existing mirrors before switching to an agent repository", async () => {
	const { schedule, changePrimary, addMirror } = await setupMachineChange();
	await withContext({ organizationId: TEST_ORG_ID }, async () => {
		await addMirror();
		await expect(changePrimary()).rejects.toThrow("Remove the mirrors");
		await backupsService.updateMirrors(schedule.shortId, { mirrors: [] });
		await changePrimary();
	});
});

test("rejects a mirror if the primary changed during validation", async ({ onTestFinished }) => {
	const { schedule, changePrimary, addMirror } = await setupMachineChange();
	const check = vi.spyOn(backendCompatibility, "getMirrorIncompatibility").mockImplementationOnce(async () => {
		await changePrimary();
		return null;
	});
	onTestFinished(() => check.mockRestore());

	await withContext({ organizationId: TEST_ORG_ID }, async () => {
		await expect(addMirror()).rejects.toThrow("primary repository changed");
		expect(await backupsService.getMirrors(schedule.id)).toEqual([]);
	});
});

test("keeps the original mirrors if saving the replacement list fails", async () => {
	const { schedule, addMirror } = await setupMachineChange();
	const next = await createTestRepository();
	await withContext({ organizationId: TEST_ORG_ID }, async () => {
		const original = await addMirror();
		await expect(
			backupsService.updateMirrors(schedule.id, {
				mirrors: [
					{ repositoryId: next.id, enabled: true },
					{ repositoryId: next.shortId, enabled: true },
				],
			}),
		).rejects.toThrow();
		expect(await backupsService.getMirrors(schedule.id)).toEqual(original);
	});
});

test("lists and saves compatible SFTP mirrors and consistently explains rejected SSH settings", async () => {
	const config: RepositoryConfig = {
		backend: "sftp",
		host: "source.example.com",
		user: "backup",
		path: "/source",
		privateKey: await cryptoUtils.sealSecret("private-key"),
		port: 22,
		skipHostKeyCheck: false,
		allowLegacySshRsa: false,
	};
	const source = await createTestRepository({ type: "sftp", config });
	const mirror = await createTestRepository({
		type: "sftp",
		config: {
			...config,
			host: "mirror.example.com",
			user: "mirror",
			path: "/mirror",
			privateKey: await cryptoUtils.sealSecret("private-key\n"),
		},
	});
	const incompatible = await createTestRepository({
		type: "sftp",
		config: { ...config, skipHostKeyCheck: true },
	});
	const schedule = await createTestBackupSchedule({ repositoryId: source.id });

	await withContext({ organizationId: TEST_ORG_ID }, async () => {
		const compatibility = await backupsService.getMirrorCompatibility(schedule.shortId);
		const rejected = compatibility.find((result) => result.repositoryId === incompatible.shortId);

		expect(compatibility).toContainEqual({ repositoryId: mirror.shortId, compatible: true, reason: null });
		expect(rejected).toMatchObject({
			compatible: false,
			reason: expect.stringMatching(/private keys and SSH settings/),
		});

		const mirrors = await backupsService.updateMirrors(schedule.shortId, {
			mirrors: [{ repositoryId: mirror.shortId, enabled: true }],
		});

		expect(mirrors).toMatchObject([{ repositoryId: mirror.shortId, enabled: true }]);
		await expect(
			backupsService.updateMirrors(schedule.shortId, {
				mirrors: [{ repositoryId: incompatible.shortId, enabled: true }],
			}),
		).rejects.toThrow(rejected!.reason!);
		expect(await backupsService.getMirrors(schedule.shortId)).toMatchObject([{ repositoryId: mirror.shortId }]);
	});
});
