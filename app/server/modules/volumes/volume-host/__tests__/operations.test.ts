import * as fs from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, expect, test, vi } from "vitest";
import * as backends from "..";
import { testVolumeConnection } from "../operations";

afterEach(() => vi.restoreAllMocks());

test("connection tests never remove files exposed by a failed unmount", async () => {
	let directory = "";
	vi.spyOn(backends, "createVolumeBackend").mockImplementation((_, path) => {
		directory = path;
		return {
			mount: async () => {
				await fs.writeFile(join(path, "backup"), "preserve");
				return { status: "mounted" };
			},
			unmount: async () => ({ status: "error", error: "busy" }),
			checkHealth: vi.fn(),
		};
	});

	try {
		const result = await Effect.runPromiseExit(testVolumeConnection({ backend: "directory", path: "/" }));
		expect(result._tag).toBe("Failure");
		expect(await fs.readFile(join(directory, "backup"), "utf8")).toBe("preserve");
	} finally {
		if (directory) await fs.rm(directory, { recursive: true, force: true });
	}
});
