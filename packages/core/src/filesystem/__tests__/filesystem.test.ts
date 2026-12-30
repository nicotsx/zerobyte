import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { logger } from "@zerobyte/core/node";
import { browseFilesystem, listFiles } from "..";

vi.mock("node:fs/promises", async (importOriginal) => ({
	...(await importOriginal<typeof fs>()),
}));

let tempRoot: string | undefined;

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	if (tempRoot) {
		await fs.rm(tempRoot, { recursive: true, force: true });
		tempRoot = undefined;
	}
});

const createDirectoryRoot = async () => {
	tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "zerobyte-volume-ops-"));
	return tempRoot;
};

test("a directory entry that lstat identifies as a link is never offered as a folder", async () => {
	const root = await createDirectoryRoot();
	const share = path.join(root, "appdata");
	await fs.mkdir(share);
	const entries = await fs.readdir(root, { withFileTypes: true });
	await fs.rename(share, path.join(root, "pool"));
	await fs.symlink("pool", share, "dir");
	const reader: { readdir(path: string, options: { withFileTypes: true }): Promise<typeof entries> } = fs;
	vi.spyOn(reader, "readdir").mockResolvedValue(entries);

	await expect(browseFilesystem(root)).resolves.toMatchObject({
		directories: [{ name: "appdata", type: "directory", isSymlink: true }],
	});
	await expect(listFiles(root)).resolves.toMatchObject({
		files: [{ path: "appdata", type: "file", isSymlink: true }],
	});
});

test("listFiles returns sorted paginated entries inside the volume", async () => {
	const volume = await createDirectoryRoot();
	await fs.mkdir(path.join(tempRoot!, "z-dir"));
	await fs.mkdir(path.join(tempRoot!, "a-dir"));
	await fs.writeFile(path.join(tempRoot!, "b-file.txt"), "hello");

	const result = await listFiles(volume, undefined, 1, 2);

	expect(result).toMatchObject({
		path: "",
		offset: 1,
		limit: 2,
		total: 3,
		hasMore: false,
	});
	expect(result.files.map((entry) => entry.name)).toEqual(["z-dir", "b-file.txt"]);
	expect(result.files[1]).toMatchObject({ path: "b-file.txt", type: "file", size: 5 });
});

test("listFiles rejects traversal outside the volume", async () => {
	const volume = await createDirectoryRoot();

	await expect(listFiles(volume, "../outside", 0, 10)).rejects.toThrow("Invalid path");
});

test("listFiles reports missing directories consistently", async () => {
	const volume = await createDirectoryRoot();
	const logError = vi.spyOn(logger, "error").mockImplementation(() => {});

	await expect(listFiles(volume, "missing", 0, 10)).rejects.toThrow("Directory not found");
	expect(logError).toHaveBeenCalledWith("Failed to list directory", {
		volumePath: tempRoot,
		requestedPath: path.join(tempRoot!, "missing"),
		error: expect.stringContaining("ENOENT"),
		code: "ENOENT",
	});
});

test("listFiles returns slash-separated paths when expanding nested folders", async () => {
	const volume = await createDirectoryRoot();
	await fs.mkdir(path.join(tempRoot!, "Default", "AppData", "Local"), { recursive: true });
	await fs.writeFile(path.join(tempRoot!, "Default", "AppData", "Local", "example.txt"), "hello");

	const folders = await listFiles(volume, "Default/AppData");
	expect(folders.files).toEqual([
		expect.objectContaining({ name: "Local", path: "Default/AppData/Local", type: "directory" }),
	]);
	const files = await listFiles(volume, folders.files[0]!.path);
	expect(files.files).toEqual([
		expect.objectContaining({ name: "example.txt", path: "Default/AppData/Local/example.txt", type: "file" }),
	]);
});

test("listFiles restores the separator when Windows realpath returns a bare drive", async () => {
	const volume = "C:\\";
	vi.stubGlobal("process", { ...process, platform: "win32" });
	const resolve = vi.spyOn(fs, "realpath").mockResolvedValue("C:");
	const read = vi.spyOn(fs, "readdir").mockResolvedValue([]);

	const result = await listFiles(volume);
	expect(resolve).toHaveBeenCalledWith("C:\\");
	expect(read).toHaveBeenCalledWith("C:\\", { withFileTypes: true });
	expect(result.files).toEqual([]);
});
