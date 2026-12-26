import { Effect } from "effect";
import { expect, test, vi } from "vitest";
import { detectCapabilities } from "../capabilities";
import { localStorageDiscoveryLayer } from "../local";
import { StorageDiscovery } from "../service";

vi.mock("../capabilities", () => ({ detectCapabilities: vi.fn() }));

test("concurrent readers share a lazy probe and a replacement runtime probes again", async () => {
	const detect = vi.mocked(detectCapabilities);
	detect
		.mockResolvedValueOnce({ rclone: true, sysAdmin: false })
		.mockResolvedValueOnce({ rclone: false, sysAdmin: true });

	const acquire = () => Effect.runPromise(Effect.provide(StorageDiscovery, localStorageDiscoveryLayer));
	const first = await acquire();
	expect(detect).not.toHaveBeenCalled();
	const results = await Promise.all([Effect.runPromise(first.capabilities), Effect.runPromise(first.capabilities)]);
	expect(results).toEqual([
		{ rclone: true, sysAdmin: false },
		{ rclone: true, sysAdmin: false },
	]);
	expect(detect).toHaveBeenCalledOnce();

	const next = await acquire();
	expect(await Effect.runPromise(next.capabilities)).toEqual({ rclone: false, sysAdmin: true });
	expect(detect).toHaveBeenCalledTimes(2);
});
