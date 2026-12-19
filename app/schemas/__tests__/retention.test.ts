import { describe, expect, test } from "vitest";
import { keepWithinDurationSchema, retentionPolicyInputSchema, retentionPolicySchema } from "../retention";

describe("keepWithinDurationSchema", () => {
	test.each(["90d", "1y6m", "2y5m7d3h", "3h7d5m2y", "007d", "0y1d", "999999h"])("accepts %j", (value) => {
		expect(keepWithinDurationSchema.parse(value)).toBe(value);
	});

	test("trims surrounding whitespace", () => {
		expect(keepWithinDurationSchema.parse(" 90d ")).toBe("90d");
	});

	test.each(["", "90", "d", "2w", "1y2w", "90D", "-5d", "1.5d", "90 d", "1y 6m", "0d", "0y0d", "1d2d", "1000000h"])(
		"rejects %j",
		(value) => {
			expect(keepWithinDurationSchema.safeParse(value).success).toBe(false);
		},
	);
});

test("only validates the duration format of retention policy input", () => {
	const storedPolicy = { keepWithinDuration: "2w" };

	expect(retentionPolicySchema.parse(storedPolicy)).toEqual(storedPolicy);
	expect(retentionPolicyInputSchema.safeParse(storedPolicy).success).toBe(false);
});
