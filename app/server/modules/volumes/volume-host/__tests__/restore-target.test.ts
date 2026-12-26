import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test } from "vitest";
import { RCLONE_CONFIG_DIR, REPOSITORY_BASE, RESTIC_CACHE_DIR } from "~/server/core/constants";
import { restoreTarget } from "../restore-target";

test.each([RCLONE_CONFIG_DIR, REPOSITORY_BASE, RESTIC_CACHE_DIR, tmpdir(), "/app"])(
	"keeps local restores outside %s",
	(root) => {
		expect(() => restoreTarget(join(root, "nested"))).toThrow("Restore target path is not allowed");
	},
);

test("preserves original-location restores and custom destinations", () => {
	expect(restoreTarget()).toBe("/");
	expect(restoreTarget("/restore/photo archive")).toBe("/restore/photo archive");
});
