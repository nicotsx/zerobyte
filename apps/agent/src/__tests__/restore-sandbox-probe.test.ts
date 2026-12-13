import { expect, test } from "vitest";
import { sandboxProbeFailure } from "../restic/restore-sandbox";

test.each([
	["bwrap: Creating new namespace failed: Permission denied", undefined, "namespaces"],
	["bwrap: Can't mount proc: Operation not permitted", undefined, "denied"],
	["spawn bwrap EACCES", "EACCES", "execution"],
	["", "ETIMEDOUT", "timeout"],
	["unexpected failure", undefined, "failed"],
] as const)("classifies the local Bubblewrap diagnostic %s", (detail, code, issue) => {
	expect(sandboxProbeFailure(detail, code)).toEqual({ kind: "unavailable", issue, detail });
});
