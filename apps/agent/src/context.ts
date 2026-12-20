import type { ResolveRestoreTarget } from "./restic/restore-target";
import type { RepositoryAccess } from "./repository-access";
import type { AgentMessage } from "@zerobyte/contracts/agent-protocol";
import type { Cause, Effect, Queue } from "effect";
import type { ResticDeps } from "@zerobyte/core/restic";
import type { TrustedRootRegistry } from "./trusted-roots";
import type { BackupScheduleBusy, JobAlreadyRunning, UpdateCommitting } from "./update-jobs";

export type RunningJob =
	| { kind: "backup"; scheduleId: string; abortController: AbortController }
	| { kind: "restore"; abortController: AbortController }
	| { kind: "restic"; abortController: AbortController; resultAcks: Queue.Queue<void> };

type JobAdmissionError = UpdateCommitting | BackupScheduleBusy | JobAlreadyRunning;

export type ControllerCommandContext = {
	repositories: RepositoryAccess;
	resolveRestoreTarget?: ResolveRestoreTarget;
	protectedPaths?: string[];
	trustedRoots: TrustedRootRegistry;
	resticDeps: (password: string) => ResticDeps;
	startJob: (
		jobId: string,
		job: RunningJob,
		run: Effect.Effect<unknown, Cause.UnknownError>,
	) => Effect.Effect<void, JobAdmissionError>;
	getRunningJob: (jobId: string) => Effect.Effect<RunningJob | undefined, never, never>;

	send: (message: AgentMessage) => Effect.Effect<void, Cause.UnknownError>;
};
