import { expect, test } from "vitest";
import { assertExpectedAccess } from "../repository-access";

test("access conflict detection compares membership regardless of order", () => {
	expect(() => assertExpectedAccess(["b", "a"], ["a", "b"])).not.toThrow();
	expect(() => assertExpectedAccess(["a", "b"], ["a", "c"])).toThrow("access changed");
	expect(() => assertExpectedAccess(["a", "b"], ["a", "a"])).toThrow("access changed");
});
