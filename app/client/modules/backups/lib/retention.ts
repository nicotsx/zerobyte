import type { RetentionPolicy } from "~/schemas/retention";

type CountKey = Exclude<keyof RetentionPolicy, "keepWithinDuration">;

export const retentionCounts = [
	{ key: "keepLast", period: "last", placeholder: "Optional" },
	{ key: "keepHourly", period: "hourly", placeholder: "Optional" },
	{ key: "keepDaily", period: "daily", placeholder: "e.g., 7" },
	{ key: "keepWeekly", period: "weekly", placeholder: "e.g., 4" },
	{ key: "keepMonthly", period: "monthly", placeholder: "e.g., 6" },
	{ key: "keepYearly", period: "yearly", placeholder: "Optional" },
] as const satisfies readonly { key: CountKey; period: string; placeholder: string }[];

type RetentionDisplayValues = Partial<Record<CountKey, number | string>> & Pick<RetentionPolicy, "keepWithinDuration">;

export function getRetentionParts(policy?: RetentionDisplayValues | null) {
	if (!policy) return [];
	const parts: string[] = [];
	for (const { key, period } of retentionCounts) {
		const count = Number(policy[key]);
		if (count) parts.push(`${count} ${period}`);
	}
	const duration = policy.keepWithinDuration?.trim();
	if (duration) parts.push(`within ${duration}`);
	return parts;
}
