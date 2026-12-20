import type { Effect } from "effect";
import type {
	ResticDumpStream,
	ResticForgetResponse,
	ResticLsResult,
	ResticStatsDto,
	RetentionPolicy,
	SnapshotInfo,
} from "@zerobyte/core/restic";
import type { Repository } from "~/server/db/schema";

type SnapshotOptions = { tags?: string[]; signal?: AbortSignal };
type ForgetOptions = { tag: string; dryRun?: boolean; signal?: AbortSignal };
type CopyOptions = {
	tag?: string;
	snapshotIds?: string[];
	customResticParams?: string[];
	signal?: AbortSignal;
	onMessage?: (message: string) => void;
};
type Tags = { add?: string[]; remove?: string[]; set?: string[] };

type Success = { success: boolean };
type Command<A> = Effect.Effect<A, Error>;

export type RepositoryExecution = {
	init: () => Command<Success & { error: string | null }>;
	snapshots: (options?: SnapshotOptions) => Command<SnapshotInfo[]>;
	ls: (snapshotId: string, path: string | undefined, offset: number, limit: number) => Command<ResticLsResult>;
	check: (signal?: AbortSignal) => Command<Success & { hasErrors: boolean; output: string; error: string | null }>;
	forget: (
		policy: RetentionPolicy,
		options: ForgetOptions,
	) => Command<Success & { data: ResticForgetResponse | null }>;
	deleteSnapshots: (snapshotIds: string[]) => Command<Success>;
	tagSnapshots: (snapshotIds: string[], tags: Tags) => Command<Success & { changes: Record<string, string> }>;
	unlock: (signal?: AbortSignal) => Command<Success & { message: string }>;
	repairIndex: (signal: AbortSignal) => Command<Success & { message: string; output: string }>;
	stats: () => Command<ResticStatsDto>;
	copy: (destination: Repository, options: CopyOptions) => Command<Success>;
};

export type DownloadOptions = { path: string; archive?: false };

export type ConsoleRequest = {
	command: string;
	args?: string[];
	onStdout: (line: string) => void;
	onStderr: (line: string) => void;
	signal?: AbortSignal;
};

export type ServerRepositoryExecution = {
	serverExecution: (repository: Repository) => RepositoryExecution;
	download: (repository: Repository, snapshotRef: string, options: DownloadOptions) => Command<ResticDumpStream>;
	runConsole: (repository: Repository, request: ConsoleRequest) => Command<{ exitCode: number }>;
};
