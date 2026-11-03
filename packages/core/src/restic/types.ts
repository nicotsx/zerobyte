import type { SafeSpawnParamsLines, SpawnResult } from "../node/spawn";
import type { Readable } from "node:stream";
import type { RepositoryConfig } from "./schemas";
import type { ResticSnapshotSummaryDto } from "./restic-dto";

export interface ResticDeps {
	resolveSecret: (encrypted: string) => Promise<string>;
	getOrganizationResticPassword: (organizationId: string) => Promise<string>;
	validateRepositoryConfig?: (config: RepositoryConfig) => void | Promise<void>;
	disableCache?: boolean;
	resticCacheDir: string;
	resticPassFile: string;
	defaultExcludes: string[];
	rcloneConfigFile: string;
	hostname?: string;
	resticCommand?: string;
	/** Applies to the restore and any stale-lock recovery it triggers. */
	spawnRestore?: (operation: "restore" | "unlock", params: SafeSpawnParamsLines) => Promise<SpawnResult>;
}

export type ResticEnv = Record<string, string>;

export interface ResticDumpStream {
	stream: Readable;
	completion: Promise<void>;
	abort: () => void;
}

export interface Snapshot {
	time: string;
	parent?: string;
	tree: string;
	paths: string[];
	hostname: string;
	username?: string;
	uid?: number;
	gid?: number;
	excludes?: string[] | null;
	tags?: string[] | null;
	program_version?: string;
	summary?: ResticSnapshotSummaryDto;
	id: string;
	short_id: string;
}
