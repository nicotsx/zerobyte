import { z } from "zod";

const durationFormatMessage = "Use a duration like 90d, 1y6m or 2y5m7d3h (units: y, m, d, h)";

export const keepWithinDurationSchema = z
	.string()
	.trim()
	.regex(/^(?:[0-9]+[ymdh])+$/, durationFormatMessage)
	.refine((duration) => /[1-9]/.test(duration), "Duration must be greater than zero")
	.refine((duration) => !/[0-9]{7}/.test(duration), "Use at most six digits per unit to avoid duration overflow")
	.refine((duration) => {
		const units = duration.match(/[ymdh]/g) ?? [];
		return new Set(units).size === units.length;
	}, "Use each duration unit only once");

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
