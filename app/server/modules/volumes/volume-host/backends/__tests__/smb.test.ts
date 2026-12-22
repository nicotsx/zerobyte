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

const mountWithPassword = (password: string, guest = false) =>
	makeSmbBackend(
		{
			backend: "smb",
			server: "nas.example.com",
			share: "backups",
			port: 445,
			username: "archive",
			password,
			guest,
			readOnly: true,
			mapToContainerUidGid: false,
			vers: "3.0",
		},
		"/mnt/archive",
	).mount();

test.each([
	{ guest: false, username: "archive", expectedPassword: password },
	{ guest: true, username: "guest", expectedPassword: "" },
])(
	"passes the SMB password only through the mount environment (guest: $guest)",
	async ({ guest, username, expectedPassword }) => {
		const safeExec = vi
			.spyOn(node, "safeExec")
			.mockResolvedValue({ exitCode: 0, stdout: "", stderr: "", timedOut: false });
		await expect(mountWithPassword(password, guest)).resolves.toEqual({ status: "mounted" });

		expect(safeExec).toHaveBeenCalledOnce();
		const [{ args, env }] = safeExec.mock.calls[0]!;
		expect(env?.PASSWD).toBe(expectedPassword);
		expect(args?.join(" ")).toContain(`username=${username}`);
		expect(args?.join(" ")).not.toContain("password=");
	},
);

const capabilityError = {
	exitCode: 2,
	stdout: "",
	stderr: "Unable to apply new capability set.\nmount: mounting share failed: Permission denied",
	timedOut: false,
};

test("retries only the capability failure with the literal password and original mount options", async () => {
	const secret = String.raw`backup\share/! %= space`;
	const safeExec = vi
		.spyOn(node, "safeExec")
		.mockResolvedValueOnce(capabilityError)
		.mockResolvedValueOnce({ exitCode: 0, stdout: "", stderr: "", timedOut: false });

	await expect(mountWithPassword(secret)).resolves.toEqual({ status: "mounted" });

	expect(safeExec).toHaveBeenCalledTimes(2);
	const [{ args, env }] = safeExec.mock.calls[0]!;
	expect(env?.PASSWD).toBe(secret);
	expect(safeExec.mock.calls[1]![0].args).toEqual([
		"-i",
		"-t",
		"cifs",
		"-o",
		`${args?.[3]},password=${secret}`,
		"//nas.example.com/backups",
		"/mnt/archive",
	]);
});

test("does not retry authentication errors", async () => {
	const safeExec = vi.spyOn(node, "safeExec").mockResolvedValue({ ...capabilityError, stderr: "Permission denied" });

	await expect(mountWithPassword("secret")).resolves.toMatchObject({
		status: "error",
		error: expect.stringContaining("Permission denied"),
	});
	expect(safeExec).toHaveBeenCalledOnce();
});

test("never interprets a comma in the password as another mount option", async () => {
	const safeExec = vi.spyOn(node, "safeExec").mockResolvedValue(capabilityError);

	await expect(mountWithPassword("secret,rw")).resolves.toMatchObject({
		status: "error",
		error: expect.stringContaining("DAC_READ_SEARCH"),
	});
	expect(safeExec).toHaveBeenCalledOnce();
});

test("does not expose the direct mount command in errors or logs", async () => {
	const secret = "sensitive-value";
	const output = `mount -o password=${secret}`;
	vi.spyOn(node, "safeExec").mockResolvedValueOnce(capabilityError).mockResolvedValueOnce({
		exitCode: 1,
		stdout: output,
		stderr: output,
		timedOut: false,
	});
	const logs = [vi.spyOn(node.logger, "debug"), vi.spyOn(node.logger, "warn"), vi.spyOn(node.logger, "error")];

	const result = await mountWithPassword(secret);
	expect(result.status).toBe("error");
	expect(JSON.stringify([result, ...logs.map((log) => log.mock.calls)])).not.toContain(secret);
});
