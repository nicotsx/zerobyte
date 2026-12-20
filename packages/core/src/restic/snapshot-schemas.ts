import { z } from "zod";
import { resticSnapshotSummarySchema } from "./restic-dto";

export const lsNodeSchema = z.object({
	name: z.string(),
	type: z.string(),
	path: z.string(),
	uid: z.number().optional(),
	gid: z.number().optional(),
	size: z.number().optional(),
	mode: z.number().optional(),
	mtime: z.string().optional(),
	atime: z.string().optional(),
	ctime: z.string().optional(),
	struct_type: z.literal("node"),
});

export const lsSnapshotInfoSchema = z.object({
	time: z.string(),
	parent: z.string().optional(),
	tree: z.string(),
	paths: z.array(z.string()),
	hostname: z.string(),
	username: z.string().optional(),
	id: z.string(),
	short_id: z.string(),
	struct_type: z.literal("snapshot"),
	message_type: z.literal("snapshot"),
});

export const lsResultSchema = z.object({
	snapshot: lsSnapshotInfoSchema.nullable(),
	nodes: lsNodeSchema.array(),
	pagination: z.object({ offset: z.number(), limit: z.number(), total: z.number(), hasMore: z.boolean() }),
});

export const snapshotInfoSchema = z.object({
	gid: z.number().optional(),
	hostname: z.string(),
	id: z.string(),
	parent: z.string().optional(),
	paths: z.array(z.string()),
	program_version: z.string().optional(),
	short_id: z.string(),
	time: z.string(),
	uid: z.number().optional(),
	username: z.string().optional(),
	tags: z.array(z.string()).optional(),
	summary: resticSnapshotSummarySchema.optional(),
});

export type SnapshotInfo = z.infer<typeof snapshotInfoSchema>;
export type ResticLsResult = z.infer<typeof lsResultSchema>;
