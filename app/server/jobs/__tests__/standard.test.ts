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
import { sharedJobs } from "../shared";
import { standardJobs } from "../standard";

const shared = [
	[FilesystemSourceHealthCheckJob, "*/30 * * * *"],
	[RepositoryHealthCheckJob, "50 12 * * *"],
	[BackupExecutionJob, "* * * * *"],
	[FilesystemSourceRecoveryJob, "*/5 * * * *"],
];

test("shared jobs run without managed volume maintenance", () => {
	expect(sharedJobs().map((job) => [job.constructor, job.cron])).toEqual(shared);
});

test("standard installations schedule each job once at its existing interval", () => {
	expect(standardJobs().map((job) => [job.constructor, job.cron])).toEqual([
		[CleanupDanglingVolumeMountsJob, "*/5 * * * *"],
		[ManagedVolumeHealthCheckJob, "*/30 * * * *"],
		[VolumeAutoRemountJob, "*/5 * * * *"],
		...shared,
	]);
});
