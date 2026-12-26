import { expect, test } from "vitest";
import { BackupExecutionJob } from "../backup-execution";
import { CleanupDanglingVolumeMountsJob } from "../cleanup-dangling";
import { VolumeHealthCheckJob } from "../healthchecks";
import { RepositoryHealthCheckJob } from "../repository-healthchecks";
import { VolumeAutoRemountJob } from "../auto-remount";
import { standardJobs } from "../standard";

test("standard installations schedule each job once at its existing interval", () => {
	expect(standardJobs().map((job) => [job.constructor, job.cron])).toEqual([
		[CleanupDanglingVolumeMountsJob, "*/5 * * * *"],
		[VolumeHealthCheckJob, "*/30 * * * *"],
		[RepositoryHealthCheckJob, "50 12 * * *"],
		[BackupExecutionJob, "* * * * *"],
		[VolumeAutoRemountJob, "*/5 * * * *"],
	]);
});
