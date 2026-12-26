import { CleanupDanglingVolumeMountsJob } from "./cleanup-dangling";
import { RepositoryHealthCheckJob } from "./repository-healthchecks";
import { BackupExecutionJob } from "./backup-execution";
import {
	FilesystemSourceHealthCheckJob,
	FilesystemSourceRecoveryJob,
	ManagedVolumeHealthCheckJob,
	VolumeAutoRemountJob,
} from "./source-health";

export const standardJobs = () => [
	new CleanupDanglingVolumeMountsJob(),
	new ManagedVolumeHealthCheckJob(),
	new FilesystemSourceHealthCheckJob(),
	new RepositoryHealthCheckJob(),
	new BackupExecutionJob(),
	new VolumeAutoRemountJob(),
	new FilesystemSourceRecoveryJob(),
];
