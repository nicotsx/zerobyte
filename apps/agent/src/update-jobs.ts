import { BACKUP_SCHEDULE_BUSY_MESSAGE } from "@zerobyte/contracts/agent-protocol";
import { Data, Effect, Exit, Scope } from "effect";

export class UpdateCommitting extends Data.TaggedError("UpdateCommitting") {
	override readonly message = "Agent is restarting for an update";
}

export class BackupScheduleBusy extends Data.TaggedError("BackupScheduleBusy") {
	override readonly message = BACKUP_SCHEDULE_BUSY_MESSAGE;
}

export class JobAlreadyRunning extends Data.TaggedError("JobAlreadyRunning") {
	override readonly message = "This job is already running";
}

export function createUpdateJobs() {
	const scope = Scope.makeUnsafe("parallel");
	const activeJobs = new Map<string, string | undefined>();
	let committing = false;

	return {
		fork: <A, E>(run: Effect.Effect<A, E>) => Effect.forkIn(run, scope),
		close: Scope.close(scope, Exit.void),
		admit(jobId: string, scheduleId?: string) {
			if (committing) return new UpdateCommitting();
			if (scheduleId !== undefined && Array.from(activeJobs.values()).includes(scheduleId)) {
				return new BackupScheduleBusy();
			}

			if (activeJobs.has(jobId)) return new JobAlreadyRunning();

			activeJobs.set(jobId, scheduleId);
		},
		finish(jobId: string) {
			activeJobs.delete(jobId);
		},
		isIdle: () => activeJobs.size === 0,
		beginCommit() {
			if (committing || activeJobs.size > 0) return false;
			committing = true;
			return true;
		},
		cancelCommit() {
			committing = false;
		},
	};
}

export type UpdateJobs = ReturnType<typeof createUpdateJobs>;
