import type { ResticForgetResponse } from "@zerobyte/core/restic";
import { fromPartial } from "@total-typescript/shoehorn";
import { expect, test } from "vitest";
import { parseRetentionCategories } from "../retention-categories";

const forgetResult = (reasons: { id: string; matches: string[] }[]) =>
	fromPartial<ResticForgetResponse>([
		{ reasons: reasons.map(({ id, matches }) => ({ snapshot: { short_id: id }, matches })) },
	]);

test("maps keep-within reasons to the within category", () => {
	const categories = parseRetentionCategories(
		forgetResult([
			{ id: "a", matches: ["within 90d"] },
			{ id: "b", matches: ["within 1y6m", "daily snapshot"] },
		]),
	);

	expect(categories.get("a")).toEqual(["within"]);
	expect(categories.get("b")).toEqual(["within", "daily"]);
});

test("keeps mapping count-based reasons", () => {
	const categories = parseRetentionCategories(
		forgetResult([{ id: "c", matches: ["last snapshot", "oldest monthly snapshot"] }]),
	);

	expect(categories.get("c")).toEqual(["last", "monthly"]);
});
