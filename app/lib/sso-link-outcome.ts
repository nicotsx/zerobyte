import { z } from "zod";

export const ssoLinkOutcomeSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("confirm"), linkId: z.uuid() }),
	z.object({ kind: z.literal("failed"), code: z.string().optional(), description: z.string().optional() }),
]);

export type SsoLinkOutcome = z.infer<typeof ssoLinkOutcomeSchema>;
