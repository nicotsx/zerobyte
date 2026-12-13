import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";
import { afterEach, expect, test, vi } from "vitest";
import { fromPartial } from "@total-typescript/shoehorn";
import * as resticServer from "@zerobyte/core/restic/server";
import { prepareBackupExecution } from "../backup-execution";
import { createTrustedRootRegistry } from "../trusted-roots";
import { resticDeps } from "../restic/deps";
import { createRunPayload } from "../commands/__tests__/backup-run.harness";

afterEach(() => vi.restoreAllMocks());

test("compares repository and source paths literally, including percent escapes", async ({ onTestFinished }) => {
	const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "repository-paths-")));
	onTestFinished(() => fs.rmSync(base, { recursive: true, force: true }));
	fs.mkdirSync(path.join(base, "%61"));
	fs.mkdirSync(path.join(base, "a", "child"), { recursive: true });
	const trustedRoots = createTrustedRootRegistry({
		roots: [{ id: "data", label: "Data", path: base, allowBackup: true }],
		builtinLocal: true,
	});
	const create = vi.spyOn(resticServer, "createRestic");
	const prepare = (source: string, repo: string) =>
		Effect.runPromise(
			prepareBackupExecution(
				{ trustedRoots, resticDeps, builtinLocal: true },
				createRunPayload({
					source: { rootId: "data", relativePath: source },
					repositoryConfig: { backend: "local", path: path.join(base, repo) },
				}),
				new AbortController().signal,
				() => {},
			),
		);

	await prepare("%61", "a");
	expect(create.mock.calls[0]![0].defaultExcludes).not.toContain(path.join(base, "a"));
	await prepare("a", "a/child");
	expect(create.mock.calls[1]![0].defaultExcludes).toContain(path.join(base, "a", "child"));
	await expect(prepare("a/child", "a")).rejects.toThrow("Backup failed");
});

test.each([false, true])(
	"backup selections cannot escape the configured root, builtinLocal=%s",
	async (builtinLocal) => {
		const parentPath = fs.mkdtempSync(path.join(os.tmpdir(), "zerobyte-backup-enforcement-"));
		const rootPath = path.join(parentPath, "allowed");
		const outsidePath = path.join(parentPath, "outside");
		fs.mkdirSync(rootPath);
		fs.mkdirSync(outsidePath);
		fs.writeFileSync(path.join(outsidePath, "private.txt"), "outside");
		fs.symlinkSync(outsidePath, path.join(rootPath, "escape"), "dir");

		const trustedRoots = createTrustedRootRegistry({
			roots: [{ id: "data", label: "Data", path: rootPath, allowBackup: true }],
			builtinLocal,
		});
		const payload = createRunPayload({
			source: { rootId: "data", relativePath: "" },
		});
		payload.options.includePaths = ["/escape/private.txt"];

		const backup = vi.fn(() => Effect.succeed({ exitCode: 0, result: null, warningDetails: null }));
		vi.spyOn(resticServer, "createRestic").mockReturnValue(fromPartial({ backup }));

		try {
			const execution = await Effect.runPromise(
				prepareBackupExecution(
					{ trustedRoots, resticDeps, builtinLocal },
					payload,
					new AbortController().signal,
					() => {},
				),
			);

			await expect(Effect.runPromise(execution.runBackup())).rejects.toThrow("Backup failed");
			expect(backup).not.toHaveBeenCalled();
		} finally {
			fs.rmSync(parentPath, { recursive: true, force: true });
		}
	},
);
