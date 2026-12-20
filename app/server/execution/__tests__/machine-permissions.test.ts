import { Array } from "effect";
import { expect, test } from "vitest";
import { allowsRepository, allowsRestore, allowsRoot } from "../machine-permissions";

const flags = [false, true];
const roots = Array.cartesianWith(flags, flags, (canBackup, canRestore) => ({ canBackup, canRestore }));
const access = Array.cartesianWith(flags, flags, (storage, sandbox) => ({ storage, sandbox }));
const cases = Array.cartesianWith(roots, access, (root, permissions) => ({ ...root, ...permissions }));

test.each(cases)(
	"remote dispatch requires the selected roots with %j",
	({ canBackup, canRestore, storage, sandbox }) => {
		const caps = {
			restore: true,
			restoreSandbox: sandbox ? ("container" as const) : undefined,
			trustedRoots: [
				{ id: "selected", label: "Selected", canBackup, canRestore },
				{ id: "other", label: "Other", canBackup: true, canRestore: true, canStoreRepository: true },
				{ id: "disk", label: "Disk", canBackup: false, canStoreRepository: storage },
			],
		};

		expect(allowsRoot(caps, "selected", "backup")).toBe(canBackup);
		expect(allowsRestore("remote", caps, "selected")).toBe(canRestore && sandbox);
		expect(allowsRepository("remote", caps, { backend: "local", path: "repo", trustedRootId: "disk" })).toBe(
			storage,
		);
	},
);
