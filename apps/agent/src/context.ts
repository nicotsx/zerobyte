import type { RestoreSandbox } from "./restic/restore-sandbox";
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
	builtinLocal: boolean;
	restore?: { sandbox: RestoreSandbox; protectedPaths: string[] };
	trustedRoots: TrustedRootRegistry;
	resticDeps: (password: string) => ResticDeps;
	startJob: (
		jobId: string,
		job: RunningJob,
		run: Effect.Effect<unknown, Cause.UnknownError>,
	) => Effect.Effect<void, JobAdmissionError>;
	getRunningJob: (jobId: string) => Effect.Effect<RunningJob | undefined, never, never>;
	reportMirrorProgress?: (commandId: string, message: string) => void;
	offerOutbound: (message: AgentMessage) => Effect.Effect<boolean, Cause.UnknownError, never>;
};
