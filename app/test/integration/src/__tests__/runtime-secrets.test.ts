import crypto from "node:crypto";
import { existsSync } from "node:fs";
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
	const parent = path.join(source, "temporary files [1] $HOME");
	const temp = path.join(parent, "tmp");
	const upper = path.join(parent, "TMP");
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

	const job = other._RUNTIME_SECRETS_DIR!;
	const jobName = path.basename(job);
	const caseInsensitive = existsSync(upper);
	const userFiles = [
		path.join(temp, "keep.txt"),
		path.join(temp, "zerobyte-restic-Ab1234", "report.pdf"),
		path.join(source, jobName, "report.pdf"),
	];
	if (caseInsensitive) {
		const alternate = path.join(upper, jobName.toUpperCase(), "PASSWORD");
		expect(await fs.realpath(alternate)).toBe(other.RESTIC_PASSWORD_FILE!);
		await expect(
			Effect.runPromise(
				restic.backup(repo, source, { ...options, includePaths: [path.relative(source, alternate)] }),
			),
		).rejects.toThrow("runtime secrets");
	} else {
		userFiles.push(path.join(upper, jobName, "report.pdf"));
		userFiles.push(path.join(temp, jobName.toUpperCase(), "report.pdf"));
	}

	for (const file of userFiles) {
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, "fixture");
	}
	await fs.writeFile(path.join(job, "new-secret"), "fixture");

	const selectedTemp = path.relative(source, caseInsensitive ? upper : temp);
	const tempFiles = userFiles.filter((file) => file.startsWith(temp + path.sep));
	const selections = [
		{ includePaths: undefined, expected: userFiles },
		{ includePaths: userFiles.map((file) => path.relative(source, file)), expected: userFiles },
		{ includePaths: [selectedTemp + "/"], expected: tempFiles },
	];

	for (const { includePaths, expected } of selections) {
		const backup = await Effect.runPromise(
			restic.backup(repo, source, { ...options, includePaths, exclude: ["!**", "!**/password"] }),
		);
		expect(backup.exitCode).toBe(0);
		const snapshot = await Effect.runPromise(restic.ls(repo, backup.result!.snapshot_id!, undefined, options));
		const files = snapshot.nodes.filter((node) => node.type === "file").map((node) => node.path);
		expect(files.sort()).toEqual([...expected].sort());
	}
});
