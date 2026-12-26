import { CleanupDanglingVolumeMountsJob } from "./cleanup-dangling";
import { VolumeHealthCheckJob } from "./healthchecks";
import { RepositoryHealthCheckJob } from "./repository-healthchecks";
import { BackupExecutionJob } from "./backup-execution";
import { VolumeAutoRemountJob } from "./auto-remount";

export const standardJobs = () => [
	new CleanupDanglingVolumeMountsJob(),
	new VolumeHealthCheckJob(),
	new RepositoryHealthCheckJob(),
	new BackupExecutionJob(),
	new VolumeAutoRemountJob(),
];
