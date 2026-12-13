import { afterEach, describe, expect, test, vi } from "vitest";
import * as cleanupModule from "../../helpers/cleanup-temporary-keys";
import * as nodeModule from "../../../node";
import { tagSnapshots } from "../tag-snapshots";
import type { ResticDeps } from "../../types";
import { Effect } from "effect";

const mockDeps: ResticDeps = {
	resolveSecret: async (s) => s,
	getOrganizationResticPassword: async () => "org-restic-password",
	resticCacheDir: "/tmp/restic-cache",
	resticPassFile: "/tmp/restic.pass",
	defaultExcludes: ["/tmp/restic.pass", "/var/lib/zerobyte/repositories"],
	rcloneConfigFile: "/root/.config/rclone/rclone.conf",
};

const config = {
	backend: "local" as const,
	path: "/tmp/restic-repo",
	isExistingRepository: true,
	customPassword: "custom-password",
};

const setup = (stdout = "") => {
	let capturedArgs: string[] = [];

	vi.spyOn(cleanupModule, "cleanupTemporaryKeys").mockImplementation(() => Promise.resolve());
	vi.spyOn(nodeModule, "safeExec").mockImplementation(async ({ args }) => {
		capturedArgs = args ?? [];
		return { exitCode: 0, stdout, stderr: "", timedOut: false };
	});

	return {
		getArgs: () => capturedArgs,
	};
};

afterEach(() => {
	vi.restoreAllMocks();
});

describe("tagSnapshots command", () => {
	test("returns only full ID changes reported by Restic", async () => {
		const oldId = "a".repeat(64);
		const newId = "b".repeat(64);
		const changed = { message_type: "changed", old_snapshot_id: oldId, new_snapshot_id: newId };
		const { getArgs } = setup(
			[changed, { ...changed, old_snapshot_id: "short" }, { message_type: "summary", changed_snapshots: 1 }]
				.map((entry) => JSON.stringify(entry))
				.join("\n"),
		);
		const result = await Effect.runPromise(
			tagSnapshots(config, [oldId], { add: ["keep"] }, { organizationId: "org-1" }, mockDeps),
		);
		expect(result.changes).toEqual({ [oldId]: newId });
		expect(getArgs()).toContain("--json");
	});

	test("treats flag-like snapshot IDs as positional args", async () => {
		const { getArgs } = setup();
		const snapshotIds = ["--help", "--password-command=sh -c 'id'"];

		await Effect.runPromise(
			tagSnapshots(config, snapshotIds, { add: ["keep"] }, { organizationId: "org-1" }, mockDeps),
		);

		const separatorIndex = getArgs().indexOf("--");
		expect(separatorIndex).toBeGreaterThan(-1);
		expect(getArgs().slice(separatorIndex + 1)).toEqual(snapshotIds);
	});
});
