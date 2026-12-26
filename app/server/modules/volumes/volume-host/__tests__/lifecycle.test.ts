import { fromPartial } from "@total-typescript/shoehorn";
import type { BackendConfig } from "@zerobyte/contracts/volumes";
import { afterEach, aroundEach, beforeEach, expect, test, vi } from "vitest";
import { db } from "~/server/db/db";
import { volumesTable } from "~/server/db/schema";
import { volumeService } from "~/server/modules/volumes/volume.service";
import { cryptoUtils } from "~/server/utils/crypto";
import { createTestVolume } from "~/test/helpers/volume";
import { createTestVolumeHost } from "~/test/helpers/volume-host";
import { withTestService } from "~/test/helpers/application-context";
import { VolumeHost } from "../service";
import { prepareLocalVolumes, unmountLocalVolumes } from "../lifecycle";

const host = createTestVolumeHost();

aroundEach((run) => withTestService(VolumeHost, host, run));

beforeEach(async () => {
	await db.delete(volumesTable);
	vi.clearAllMocks();
	host.run.mockResolvedValue({ status: "unmounted" });
	vi.spyOn(volumeService, "updateVolume").mockResolvedValue(undefined as never);
	vi.spyOn(volumeService, "mountVolume").mockResolvedValue({ status: "mounted", error: undefined });
});

afterEach(() => {
	vi.restoreAllMocks();
});

test("passes decrypted managed-volume credentials to startup normalization", async () => {
	const actual = await vi.importActual<typeof import("~/server/utils/crypto")>("~/server/utils/crypto");
	vi.spyOn(cryptoUtils, "resolveSecret").mockImplementation(actual.cryptoUtils.resolveSecret);
	const config = {
		backend: "smb" as const,
		server: "nas",
		share: "backups",
		port: 445,
		vers: "auto" as const,
		mapToContainerUidGid: false,
		password: "stored-password",
	};
	const volume = await createTestVolume({
		type: "smb",
		status: "unmounted",
		autoRemount: false,
		config: { ...config, password: await actual.cryptoUtils.sealSecret(config.password) },
	});

	await prepareLocalVolumes();

	expect(volumeService.updateVolume).toHaveBeenCalledWith(volume.shortId, { config });
});

test("applies current config defaults to stored managed volumes during startup", async () => {
	vi.mocked(volumeService.updateVolume).mockRestore();
	const volume = await createTestVolume({
		type: "smb",
		status: "unmounted",
		autoRemount: false,
		config: fromPartial<BackendConfig>({ backend: "smb", server: "nas.example", share: "archive" }),
	});

	await prepareLocalVolumes();

	const updated = await db.query.volumesTable.findFirst({ where: { id: volume.id } });
	expect(updated?.config).toEqual({
		backend: "smb",
		server: "nas.example",
		share: "archive",
		port: 445,
		vers: "auto",
		mapToContainerUidGid: false,
	});
});

test("remounts saved local managed volumes without retrying other source states", async () => {
	const mountBackend = {
		type: "nfs" as const,
		config: {
			backend: "nfs" as const,
			server: "nas.example",
			exportPath: "/data",
			version: "4" as const,
			port: 2049,
			readOnly: false,
		},
	};

	const mounted = await createTestVolume({
		...mountBackend,
		name: "Startup mounted",
		autoRemount: false,
		status: "mounted",
	});
	const retryableError = await createTestVolume({
		...mountBackend,
		name: "Startup retryable error",
		autoRemount: true,
		status: "error",
	});
	const nonRetryableError = await createTestVolume({
		...mountBackend,
		name: "Startup non-retryable error",
		autoRemount: false,
		status: "error",
	});
	const unmounted = await createTestVolume({ ...mountBackend, name: "Startup unmounted", status: "unmounted" });
	const remoteManaged = await createTestVolume({
		...mountBackend,
		name: "Startup remote managed",
		agentId: "remote-agent",
		status: "mounted",
	});
	const remoteFilesystem = await createTestVolume({
		name: "Startup remote filesystem",
		agentId: "remote-agent",
		sourceKind: "filesystem",
		config: null,
		type: null,
		trustedRootId: "photos",
		relativePath: "",
		autoRemount: false,
		status: "mounted",
	});
	const localFilesystem = await createTestVolume({
		name: "Startup local filesystem",
		sourceKind: "filesystem",
		config: null,
		type: null,
		trustedRootId: "photos",
		relativePath: "",
		autoRemount: false,
		status: "mounted",
	});
	const mountVolume = vi.mocked(volumeService.mountVolume);
	mountVolume.mockRejectedValueOnce(new Error("mount failed"));

	await prepareLocalVolumes();

	expect(volumeService.updateVolume).toHaveBeenCalledTimes(4);
	expect(volumeService.updateVolume).not.toHaveBeenCalledWith(remoteManaged.shortId, expect.anything());
	expect(mountVolume).toHaveBeenCalledTimes(2);
	expect(mountVolume).toHaveBeenCalledWith(mounted.shortId);
	expect(mountVolume).toHaveBeenCalledWith(retryableError.shortId);
	expect(mountVolume).not.toHaveBeenCalledWith(nonRetryableError.shortId);
	expect(mountVolume).not.toHaveBeenCalledWith(unmounted.shortId);
	expect(mountVolume).not.toHaveBeenCalledWith(remoteManaged.shortId);
	expect(mountVolume).not.toHaveBeenCalledWith(remoteFilesystem.shortId);
	expect(mountVolume).not.toHaveBeenCalledWith(localFilesystem.shortId);
});

test.each(["mounted", "unmounted", "error"] as const)(
	"rechecks local directory volumes with status %s even without auto-remount",
	async (status) => {
		const directory = await createTestVolume({ status, autoRemount: false });
		const remoteDirectory = await createTestVolume({ status, autoRemount: false, agentId: "remote-agent" });

		await prepareLocalVolumes();

		expect(volumeService.mountVolume).toHaveBeenCalledExactlyOnceWith(directory.shortId);
		expect(volumeService.mountVolume).not.toHaveBeenCalledWith(remoteDirectory.shortId);
	},
);

test("unmounts saved local managed volumes without changing stored intent", async () => {
	const localManaged = await createTestVolume({
		name: "Shutdown local managed",
		status: "mounted",
		type: "nfs",
		config: { backend: "nfs", server: "nas", exportPath: "/data", version: "4", port: 2049, readOnly: false },
	});
	await createTestVolume({ name: "Directory without a mount", status: "mounted" });
	await createTestVolume({
		name: "Shutdown remote managed",
		agentId: "remote-agent",
		status: "mounted",
	});
	await createTestVolume({
		name: "Shutdown remote filesystem",
		agentId: "remote-agent",
		sourceKind: "filesystem",
		config: null,
		type: null,
		trustedRootId: "photos",
		relativePath: "",
		autoRemount: false,
		status: "mounted",
	});

	await unmountLocalVolumes();

	expect(host.run).toHaveBeenCalledExactlyOnceWith(localManaged, "unmount");
	const updated = await db.query.volumesTable.findFirst({ where: { id: localManaged.id } });

	expect(updated?.status).toBe("mounted");
});

test("a failed unmount does not prevent cleanup of the other mounts", async () => {
	const config = {
		backend: "nfs",
		server: "nas",
		exportPath: "/data",
		version: "4",
		port: 2049,
		readOnly: false,
	} as const;
	const first = await createTestVolume({ type: "nfs", config });
	const second = await createTestVolume({ type: "nfs", config });
	host.run.mockRejectedValueOnce(new Error("unmount failed"));

	await expect(unmountLocalVolumes()).rejects.toThrow("Failed to unmount local volumes");

	expect(host.run).toHaveBeenCalledWith(first, "unmount");
	expect(host.run).toHaveBeenCalledWith(second, "unmount");
	expect(host.drainMountChanges).toHaveBeenCalledTimes(2);
	expect(host.cleanupDanglingMounts).toHaveBeenCalledOnce();
	const [before, after] = host.drainMountChanges.mock.invocationCallOrder;
	expect(before).toBeLessThan(host.run.mock.invocationCallOrder[0]!);
	expect(after).toBeGreaterThan(host.run.mock.invocationCallOrder[1]!);
	expect(after).toBeLessThan(host.cleanupDanglingMounts.mock.invocationCallOrder[0]!);
});

test("a backend error result rejects cleanup even when unmount resolves", async () => {
	await createTestVolume({
		name: "Busy mount",
		status: "mounted",
		type: "nfs",
		config: { backend: "nfs", server: "nas", exportPath: "/data", version: "4", port: 2049, readOnly: false },
	});
	host.run.mockResolvedValueOnce({ status: "error", error: "busy" });

	await expect(unmountLocalVolumes()).rejects.toMatchObject({
		errors: expect.arrayContaining([expect.objectContaining({ message: "Failed to unmount Busy mount: busy" })]),
	});
});
