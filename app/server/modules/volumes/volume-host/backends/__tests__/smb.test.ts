import * as node from "@zerobyte/core/node";
import { afterEach, expect, test, vi } from "vitest";
import { makeSmbBackend } from "../smb";

vi.mock("node:os", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:os")>()),
	platform: () => "linux",
}));

vi.mock("node:fs/promises", () => ({ access: vi.fn(), mkdir: vi.fn() }));
vi.mock("../../fs", () => ({ getMountForPath: vi.fn() }));

afterEach(() => vi.restoreAllMocks());

const password = String.raw`backup\share/!, space`;

test.each([
	{ guest: false, username: "archive", expectedPassword: password },
	{ guest: true, username: "guest", expectedPassword: "" },
])(
	"passes the SMB password only through the mount environment (guest: $guest)",
	async ({ guest, username, expectedPassword }) => {
		const safeExec = vi
			.spyOn(node, "safeExec")
			.mockResolvedValue({ exitCode: 0, stdout: "", stderr: "", timedOut: false });
		const backend = makeSmbBackend(
			{
				backend: "smb",
				server: "nas.example.com",
				share: "backups",
				port: 445,
				vers: "3.0",
				username: "archive",
				password,
				guest,
				readOnly: true,
				mapToContainerUidGid: false,
			},
			"/mnt/archive",
		);

		await expect(backend.mount()).resolves.toEqual({ status: "mounted" });

		expect(safeExec).toHaveBeenCalledOnce();
		const [{ args, env }] = safeExec.mock.calls[0]!;
		expect(env?.PASSWD).toBe(expectedPassword);
		expect(args?.join(" ")).toContain(`username=${username}`);
		expect(args?.join(" ")).not.toContain("password=");
	},
);
