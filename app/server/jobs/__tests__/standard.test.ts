import { expect, test } from "vitest";
import { BackupExecutionJob } from "../backup-execution";
import { CleanupDanglingVolumeMountsJob } from "../cleanup-dangling";
import { RepositoryHealthCheckJob } from "../repository-healthchecks";
import {
	FilesystemSourceHealthCheckJob,
	FilesystemSourceRecoveryJob,
	ManagedVolumeHealthCheckJob,
	VolumeAutoRemountJob,
} from "../source-health";
import { standardJobs } from "../standard";

test("standard installations schedule each job once at its existing interval", () => {
	expect(standardJobs().map((job) => [job.constructor, job.cron])).toEqual([
		[CleanupDanglingVolumeMountsJob, "*/5 * * * *"],
		[ManagedVolumeHealthCheckJob, "*/30 * * * *"],
		[FilesystemSourceHealthCheckJob, "*/30 * * * *"],
		[RepositoryHealthCheckJob, "50 12 * * *"],
		[BackupExecutionJob, "* * * * *"],
		[VolumeAutoRemountJob, "*/5 * * * *"],
		[FilesystemSourceRecoveryJob, "*/5 * * * *"],
	]);
});
