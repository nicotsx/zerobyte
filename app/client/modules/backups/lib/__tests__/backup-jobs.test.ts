import { describe, expect, test } from "vitest";
import { describeCron } from "../backup-jobs";

describe("describeCron", () => {
	test.each([
		["", "Manual only"],
		["0 2 * * *", "Daily 02:00"],
		["0 * * * *", "Hourly at :00"],
		["20 */4 * * *", "Every 4h at :20"],
		["0 12 * * 1,3,5", "Mon, Wed, Fri 12:00"],
		["0 6 1 * *", "Monthly on 1 · 06:00"],
		["0 0 1 1 *", "0 0 1 1 *"],
	])("%s reads as %s", (cron, description) => {
		expect(describeCron(cron)).toBe(description);
	});
});
