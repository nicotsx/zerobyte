import { z } from "zod";

// Positive restic duration, each unit at most once. Restic silently overflows on very large numbers.
const RESTIC_DURATION_REGEX = /^(?=.*[1-9])(?!.*([ymdh]).*\1)(?:\d{1,6}[ymdh])+$/;

export const keepWithinDurationSchema = z
	.string()
	.trim()
	.regex(RESTIC_DURATION_REGEX, "Use a duration like 90d, 1y6m or 2y5m7d3h (units: y, m, d, h)");

export const retentionPolicySchema = z.object({
	keepLast: z.number().optional(),
	keepHourly: z.number().optional(),
	keepDaily: z.number().optional(),
	keepWeekly: z.number().optional(),
	keepMonthly: z.number().optional(),
	keepYearly: z.number().optional(),
	keepWithinDuration: z.string().optional(),
});

export const retentionPolicyInputSchema = retentionPolicySchema.extend({
	keepWithinDuration: keepWithinDurationSchema.optional(),
});

export type RetentionPolicy = z.infer<typeof retentionPolicySchema>;
