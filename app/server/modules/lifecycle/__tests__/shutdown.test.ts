import { afterEach, expect, test, vi } from "vitest";
import { createTestVolume } from "~/test/helpers/volume";
import { db } from "~/server/db/db";
import { volumeService } from "~/server/modules/volumes/volume.service";
import { useLocalVolumeHost } from "~/test/helpers/volume-host";

useLocalVolumeHost();

const loadShutdownModule = async () => {
	const moduleUrl = new URL("../shutdown.ts", import.meta.url);
	moduleUrl.searchParams.set("test", crypto.randomUUID());

	return import(moduleUrl.href);
};

afterEach(() => {
	vi.restoreAllMocks();
});

test("unmounts saved local managed volumes without changing stored intent", async () => {
	const events: string[] = [];
	const localManaged = await createTestVolume({
		name: "Shutdown local managed",
		status: "mounted",
		type: "nfs",
		config: { backend: "nfs", server: "nas", exportPath: "/data", version: "4", port: 2049, readOnly: false },
	});
	await createTestVolume({ name: "Directory without a mount", status: "mounted" });
	const remoteManaged = await createTestVolume({
		name: "Shutdown remote managed",
		agentId: "remote-agent",
		status: "mounted",
	});
	const remoteFilesystem = await createTestVolume({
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

	const unmountVolume = vi.spyOn(volumeService, "unmountVolume").mockImplementation(async (shortId) => {
		events.push(`volume.unmount:${shortId}`);
		return { status: "unmounted", error: undefined };
	});

	const { unmountLocalVolumes } = await loadShutdownModule();

	await unmountLocalVolumes();

	expect(events).toEqual([`volume.unmount:${localManaged.shortId}`]);
	expect(unmountVolume).toHaveBeenCalledWith(localManaged.shortId, { persistStatus: false });
	expect(unmountVolume).not.toHaveBeenCalledWith(remoteManaged.shortId, expect.anything());
	expect(unmountVolume).not.toHaveBeenCalledWith(remoteFilesystem.shortId, expect.anything());

	const updated = await db.query.volumesTable.findFirst({ where: { id: localManaged.id } });

	expect(updated?.status).toBe("mounted");
});

test("a backend error result rejects cleanup even when unmount resolves", async () => {
	await createTestVolume({
		name: "Busy mount",
		status: "mounted",
		type: "nfs",
		config: { backend: "nfs", server: "nas", exportPath: "/data", version: "4", port: 2049, readOnly: false },
	});
	vi.spyOn(volumeService, "unmountVolume").mockResolvedValue({ status: "error", error: "busy" });
	const { unmountLocalVolumes } = await loadShutdownModule();
	await expect(unmountLocalVolumes()).rejects.toMatchObject({
		errors: expect.arrayContaining([expect.objectContaining({ message: "Failed to unmount Busy mount: busy" })]),
	});
});
