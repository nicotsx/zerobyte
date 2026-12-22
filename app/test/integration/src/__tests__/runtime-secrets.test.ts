import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { expect, test, vi } from "vitest";
import { buildEnv, cleanupTemporaryKeys } from "@zerobyte/core/restic/server";
import { createIntegrationRestic, integrationResticDeps } from "../helpers/restic";

test("backups omit runtime secrets without hiding identically named user data", async ({ onTestFinished }) => {
	const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "zerobyte-secret-test-"));
	onTestFinished(() => fs.rm(workspace, { recursive: true, force: true }));

	const source = path.join(await fs.realpath(workspace), "source");
	const temp = path.join(source, "temporary files [1]");
	await fs.mkdir(temp, { recursive: true });
	const tmpdir = vi.spyOn(os, "tmpdir").mockReturnValue(temp);
	onTestFinished(() => {
		tmpdir.mockRestore();
	});

	const repo = { backend: "local" as const, path: path.join(workspace, "repo") };
	const restic = createIntegrationRestic(workspace, crypto.randomUUID());
	const options = { organizationId: "first" };
	await Effect.runPromise(restic.init(repo, options));

	const deps = integrationResticDeps(workspace, crypto.randomUUID());
	const other = await buildEnv({ ...repo, cacert: "test certificate" }, "second", deps);
	onTestFinished(() => cleanupTemporaryKeys(other, deps));

	const legacy = "zerobyte-restic-Ab1234/zerobyte-pass-0123456789abcdef.txt";
	const otherFiles = [
		"zerobyte-restic-secrets-backup/report.pdf",
		"zerobyte-restic-secrets/job-123456/password",
		legacy,
	];
	const tempDir = path.relative(source, temp);
	const selectedFiles = [path.join(tempDir, "keep.txt"), ...otherFiles];
	const userFiles = selectedFiles.map((file) => path.join(source, file));
	for (const file of [...userFiles, path.join(temp, legacy), path.join(other._RUNTIME_SECRETS_DIR!, "new-secret")]) {
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, "fixture");
	}

	for (const includePaths of [undefined, selectedFiles, [tempDir + "/", ...otherFiles]]) {
		const backup = await Effect.runPromise(
			restic.backup(repo, source, { ...options, includePaths, exclude: ["!**"] }),
		);
		const snapshot = await Effect.runPromise(restic.ls(repo, backup.result!.snapshot_id!, undefined, options));
		const files = snapshot.nodes.filter((node) => node.type === "file").map((node) => node.path);
		expect(files).toEqual(expect.arrayContaining(userFiles));
		expect(files).not.toContain(path.join(temp, legacy));
		expect(files.filter((file) => file.startsWith(path.join(temp, "zerobyte-restic-secrets")))).toEqual([]);
	}
});
