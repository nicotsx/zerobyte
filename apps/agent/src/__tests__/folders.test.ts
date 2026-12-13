import { mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_AGENT_TRUSTED_ROOTS } from "@zerobyte/contracts/agent-protocol";
import { afterEach, expect, test } from "vitest";
import { addFolders, allowRepositoryFolders, allowRestoreFolders, listFolders } from "../folders";
import { runTest } from "./effect-test-support";

const temporary: string[] = [];

afterEach(async () => {
	await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const setup = async () => {
	const directory = await realpath(await mkdtemp(join(tmpdir(), "zerobyte-folders-")));
	temporary.push(directory);

	const config = join(directory, "agent.json");
	const first = join(directory, "first");
	const second = join(directory, "second");

	await writeFile(
		config,
		JSON.stringify({
			controllerUrl: "wss://controller.test/api/v1/agents/connect",
			token: "saved-identity",
			roots: [],
		}),
		{ mode: 0o600 },
	);
	await mkdir(first);
	await mkdir(second);

	const add = (paths: string[]) => runTest(addFolders(config, paths));
	const list = () => runTest(listFolders(config));
	const readSaved = async () => JSON.parse(await readFile(config, "utf8"));

	return { directory, config, first, second, add, list, readSaved };
};

test("folders added across commands keep earlier identities and the credential", async () => {
	const { config, first, second, add, list, readSaved } = await setup();

	await add([first]);
	const [original] = (await readSaved()).roots;
	await add([second]);

	const saved = await readSaved();
	expect(saved.roots[0]).toEqual(original);
	expect(saved.token).toBe("saved-identity");
	expect(await list()).toEqual([
		{ label: "first", path: first, allowBackup: true, allowRestore: false },
		{ label: "second", path: second, allowBackup: true, allowRestore: false },
	]);
	expect((await stat(config)).mode & 0o777).toBe(0o600);
});

test("multiple selections and symlink aliases do not duplicate shared folders", async () => {
	const { directory, first, second, add, list } = await setup();
	const alias = join(directory, "alias");
	await symlink(first, alias);

	await add([first, second, alias]);

	expect(await list()).toHaveLength(2);
	expect(await add([alias, first])).toEqual([]);
});

test("an invalid selection leaves the configuration unchanged", async () => {
	const { config, directory, first, add } = await setup();
	const file = join(directory, "file");
	await writeFile(file, "not a directory");
	const original = await readFile(config, "utf8");

	await expect(add([first, join(directory, "missing")])).rejects.toThrow();
	await expect(add([first, file])).rejects.toThrow("not a directory");
	expect(await readFile(config, "utf8")).toBe(original);
	expect(await readdir(directory)).toEqual(expect.not.arrayContaining([expect.stringMatching(/\.tmp$/)]));
});

test("labels stay unique next to an unavailable saved root", async () => {
	const { config, first, second, add, readSaved } = await setup();
	const roots = [{ id: "saved-root", label: "second", path: first, allowBackup: false }];
	await writeFile(config, JSON.stringify({ ...(await readSaved()), roots }));
	await rm(first, { recursive: true });

	expect(await add([second])).toEqual([second]);
	expect((await readSaved()).roots).toEqual([
		...roots,
		{ id: expect.any(String), label: "second (2)", path: second, allowBackup: true },
	]);
});

test("the configured root limit is enforced before saving", async () => {
	const { config, first, second, add, readSaved } = await setup();
	const roots = Array.from({ length: MAX_AGENT_TRUSTED_ROOTS }, (_, index) => ({
		id: `root-${index}`,
		label: `Root ${index}`,
		path: first,
	}));
	await writeFile(config, JSON.stringify({ ...(await readSaved()), roots }));
	const original = await readFile(config, "utf8");

	await expect(add([second])).rejects.toThrow("at most");
	expect(await readFile(config, "utf8")).toBe(original);
});

test("enabling restore preserves a backup root's identity and adds new roots with restore access only", async () => {
	const { directory, config, first, second, add, list, readSaved } = await setup();
	const alias = join(directory, "alias");
	await symlink(first, alias);
	await add([first]);
	const [backupRoot] = (await readSaved()).roots;

	expect(await runTest(allowRestoreFolders(config, [alias, second, first]))).toEqual([first, second]);
	expect(await runTest(allowRestoreFolders(config, [first, second]))).toEqual([]);
	expect((await readSaved()).roots[0]).toEqual({ ...backupRoot, allowRestore: true });
	expect(await list()).toEqual([
		{ label: "first", path: first, allowBackup: true, allowRestore: true },
		{ label: "second", path: second, allowBackup: false, allowRestore: true },
	]);

	expect(await add([second])).toEqual([second]);
	expect((await list())[1]).toMatchObject({ allowBackup: true, allowRestore: true });
});

test("storage permission alone does not grant backups or restores", async () => {
	const { config, first, list } = await setup();
	expect(await runTest(allowRepositoryFolders(config, [first]))).toEqual([first]);
	expect(await runTest(allowRepositoryFolders(config, [first]))).toEqual([]);
	expect(await list()).toEqual([
		{ label: "first", path: first, allowBackup: false, allowRestore: false, allowRepository: true },
	]);
});
