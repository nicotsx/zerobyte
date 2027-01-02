import { Effect } from "effect";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import * as nodeModule from "../../../node";
import type { ResticDeps } from "../../types";
import { forget } from "../forget";

afterEach(() => {
	vi.restoreAllMocks();
});

test("passes the retention window to Restic's forget command", async () => {
	const exec = vi.spyOn(nodeModule, "safeExec").mockResolvedValue({
		exitCode: 0,
		stdout: JSON.stringify([
			{
				keep: [{ paths: ["/data"] }],
				reasons: [{ snapshot: { short_id: "snapshot", paths: ["/data"] }, matches: ["daily snapshot"] }],
			},
		]),
		stderr: "",
		timedOut: false,
	});

	const deps: ResticDeps = {
		resolveSecret: async (secret) => secret,
		getOrganizationResticPassword: async () => "test-password",
		resticCacheDir: "/tmp/restic-cache",
		resticPassFile: "/tmp/restic.pass",
		defaultExcludes: [],
		rcloneConfigFile: "/tmp/rclone.conf",
	};

	const result = await Effect.runPromise(
		forget(
			{ backend: "local", path: "/tmp/restic-repo" },
			{ keepWithinDuration: "7d" },
			{ organizationId: "org-1", tag: "schedule-1", dryRun: true },
			deps,
		),
	);

	expect(result.data).toEqual([{ reasons: [{ snapshot: { short_id: "snapshot" }, matches: ["daily snapshot"] }] }]);
	const args = exec.mock.calls[0]?.[0].args ?? [];
	const flagIndex = args.indexOf("--keep-within");

	expect(flagIndex).toBeGreaterThanOrEqual(0);
	expect(args[flagIndex + 1]).toBe("7d");
});

const setupLiveForget = (script: string, onTestFinished: (cleanup: () => void) => void) => {
	const dir = mkdtempSync(join(tmpdir(), "zerobyte-forget-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const command = join(dir, "restic");
	writeFileSync(command, `#!/bin/sh\n${script}\n`, { mode: 0o700 });

	const deps: ResticDeps = {
		resticCommand: command,
		resolveSecret: async (secret) => secret,
		getOrganizationResticPassword: async () => "test-password",
		resticCacheDir: dir,
		resticPassFile: join(dir, "restic.pass"),
		defaultExcludes: [],
		rcloneConfigFile: join(dir, "rclone.conf"),
	};

	const run = (signal?: AbortSignal) =>
		Effect.runPromise(
			forget(
				{ backend: "local", path: join(dir, "repo") },
				{ keepDaily: 7 },
				{ organizationId: "org-1", tag: "schedule-1", signal },
				deps,
			),
		);

	return { dir, run };
};

test.skipIf(process.platform === "win32")("completes a live forget with large stdout", async ({ onTestFinished }) => {
	const { dir, run } = setupLiveForget(
		'printf "%s\\n" "$@" > "$(dirname "$0")/args"\nhead -c 2097152 /dev/zero',
		onTestFinished,
	);

	await expect(run()).resolves.toEqual({ success: true, data: null });
	expect(readFileSync(join(dir, "args"), "utf8").trim().split("\n")).toEqual([
		"--repo",
		`local:${join(dir, "repo")}`,
		"forget",
		"--group-by",
		"tags",
		"--tag",
		"schedule-1",
		"--keep-daily",
		"7",
		"--prune",
		"--json",
	]);
});

test.skipIf(process.platform === "win32")(
	"preserves the Restic error after large live forget output",
	async ({ onTestFinished }) => {
		const { run } = setupLiveForget(
			"head -c 2097152 /dev/zero\nprintf 'repository locked\\n' >&2\nexit 11",
			onTestFinished,
		);

		await expect(run()).rejects.toMatchObject({ code: 11, details: expect.stringContaining("repository locked") });
	},
);

test.skipIf(process.platform === "win32")(
	"waits for the live forget process to close after cancellation",
	async ({ onTestFinished }) => {
		const { dir, run } = setupLiveForget(
			`cd "$(dirname "$0")"\ntrap 'printf finished > finished; exit 130' TERM\nprintf ready > ready\nwhile :; do sleep 0.1; done`,
			onTestFinished,
		);
		const controller = new AbortController();
		const rejection = expect(run(controller.signal)).rejects.toMatchObject({ code: 1 });
		try {
			await vi.waitFor(() => expect(existsSync(join(dir, "ready"))).toBe(true));
		} finally {
			controller.abort();
		}
		await rejection;
		expect(existsSync(join(dir, "finished"))).toBe(true);
	},
);
