import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { db } from "~/server/db/db";
import { appMetadataTable, usersTable } from "~/server/db/schema";
import { createUser } from "~/test/helpers/user-org";
import { runMigrations } from "../migrations";

const checkpoint = "migration:00011-cleanup-restic-workspaces";
const email = "upgrade@example.com";
const password = "zerobyte-pass-0123456789abcdef.txt";

const hasCheckpoint = async () =>
	(await db.query.appMetadataTable.findFirst({ where: { key: checkpoint } })) !== undefined;

const simulateUpgrade = async () => {
	await runMigrations();
	expect(await hasCheckpoint()).toBe(true);
	await createUser(email);
	await db.delete(appMetadataTable).where(eq(appMetadataTable.key, checkpoint));
};

const makeWorkspace = async (temp: string, name: string, files: string[] = [password]) => {
	const directory = path.join(temp, name);
	await fs.mkdir(directory, { mode: 0o700 });
	for (const file of files) {
		await fs.writeFile(path.join(directory, file), "fixture", { mode: 0o600 });
	}
	return directory;
};

describe.skipIf(process.platform === "win32")("00011-cleanup-restic-workspaces", () => {
	let temp: string;

	beforeEach(async () => {
		temp = await fs.mkdtemp(path.join(os.tmpdir(), "workspace-cleanup-"));
		vi.spyOn(os, "tmpdir").mockReturnValue(temp);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await fs.rm(temp, { recursive: true, force: true });
		await db.delete(usersTable).where(eq(usersTable.email, email));
		await db.delete(appMetadataTable).where(eq(appMetadataTable.key, checkpoint));
	});

	test("skips fresh installs and cleans up once on upgrade", async () => {
		const name = "zerobyte-restic-Ab12xY";
		await makeWorkspace(temp, name, [
			password,
			"zerobyte-gcs-0123456789abcdef.json",
			"zerobyte-ssh-0123456789abcdef",
			"zerobyte-known-hosts-0123456789abcdef",
			"zerobyte-cacert-0123456789abcdef.pem",
		]);

		await simulateUpgrade();
		expect(await fs.readdir(temp)).toEqual([name]);
		await runMigrations();
		expect(await fs.readdir(temp)).toEqual([]);
		expect(await hasCheckpoint()).toBe(true);

		await makeWorkspace(temp, name);
		await runMigrations();
		expect(await fs.readdir(temp)).toEqual([name]);
	});

	test("leaves lookalikes, other files, links and subdirectories untouched", async () => {
		await simulateUpgrade();
		const keep = ["report.pdf", "zerobyte-pass-0123456789abcde.txt", "zerobyte-ssh-0123456789abcdef.bak"];
		const dir = await makeWorkspace(temp, "zerobyte-restic-aBc123", [password, ...keep]);
		const outside = await makeWorkspace(temp, "outside");
		await fs.symlink(outside, path.join(temp, "zerobyte-restic-Symlnk"), "dir");
		const link = "zerobyte-ssh-0123456789abcdef";
		await fs.symlink(path.join(outside, password), path.join(dir, link));
		await makeWorkspace(dir, "work-Ab1234");
		const hardlink = "zerobyte-gcs-0123456789abcdef.json";
		await fs.link(path.join(dir, "report.pdf"), path.join(dir, hardlink));
		const current = await makeWorkspace(temp, "zerobyte-restic-secrets-aBc123");

		await runMigrations();

		expect((await fs.readdir(dir)).sort()).toEqual([...keep, link, hardlink, "work-Ab1234"].sort());
		expect(await fs.readdir(path.join(dir, "work-Ab1234"))).toEqual([password]);
		expect(await fs.readdir(outside)).toEqual([password]);
		expect(await fs.readdir(current)).toEqual([password]);
	});

	test("skips directories and files with unexpected permissions", async () => {
		await simulateUpgrade();
		const publicDir = await makeWorkspace(temp, "zerobyte-restic-public");
		await fs.chmod(publicDir, 0o755);
		const publicFile = await makeWorkspace(temp, "zerobyte-restic-Ab1234");
		await fs.chmod(path.join(publicFile, password), 0o644);

		await runMigrations();

		expect(await fs.readdir(publicDir)).toEqual([password]);
		expect(await fs.readdir(publicFile)).toEqual([password]);
	});

	test("skips a shared temp directory without the sticky bit", async () => {
		await simulateUpgrade();
		const dir = await makeWorkspace(temp, "zerobyte-restic-Ab1234");
		await fs.chmod(temp, 0o777);

		await runMigrations();
		expect(await hasCheckpoint()).toBe(false);
		expect(await fs.readdir(dir)).toEqual([password]);

		await fs.chmod(temp, 0o1777);
		await runMigrations();
		expect(await hasCheckpoint()).toBe(true);
		expect(await fs.readdir(temp)).toEqual([]);
	});

	test("continues after a failed removal and retries on the next startup", async () => {
		await simulateUpgrade();
		await makeWorkspace(temp, "zerobyte-restic-Ab1234");
		await makeWorkspace(temp, "zerobyte-restic-Cd5678");
		vi.spyOn(fs, "unlink").mockRejectedValueOnce(new Error("Could not remove fixture"));

		await runMigrations();
		expect(await hasCheckpoint()).toBe(false);
		expect(await fs.readdir(temp)).toHaveLength(1);

		await runMigrations();
		expect(await hasCheckpoint()).toBe(true);
		expect(await fs.readdir(temp)).toEqual([]);
	});
});
