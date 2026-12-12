import type { RetentionPolicy } from "@zerobyte/core/restic";
import { restic } from "~/server/core/restic";
import type { Repository } from "~/server/db/schema";

type CopyOptions = Omit<Parameters<typeof restic.copy>[2], "organizationId">;
type Tags = Parameters<typeof restic.tagSnapshots>[2];

export const repositoryRestic = ({ config, organizationId }: Repository) => ({
	init: () => restic.init(config, { organizationId }),
	snapshots: (options: { tags?: string[]; signal?: AbortSignal } = {}) =>
		restic.snapshots(config, { ...options, organizationId }),
	ls: (snapshotId: string, path: string | undefined, offset: number, limit: number) =>
		restic.ls(config, snapshotId, path, { organizationId, offset, limit }),
	check: (signal?: AbortSignal) => restic.check(config, { organizationId, signal }),
	forget: (policy: RetentionPolicy, options: { tag: string; dryRun?: boolean; signal?: AbortSignal }) =>
		restic.forget(config, policy, { ...options, organizationId }),
	deleteSnapshots: (ids: string[]) => restic.deleteSnapshots(config, ids, { organizationId }),
	tagSnapshots: (ids: string[], tags: Tags) => restic.tagSnapshots(config, ids, tags, { organizationId }),
	unlock: (signal?: AbortSignal) => restic.unlock(config, { organizationId, signal }),
	repairIndex: (signal: AbortSignal) => restic.repairIndex(config, { organizationId, signal }),
	stats: () => restic.stats(config, { organizationId }),
	copy: (destination: Repository, options: CopyOptions) =>
		restic.copy(config, destination.config, { ...options, organizationId }),
});
