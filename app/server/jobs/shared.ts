import { BackupExecutionJob } from "./backup-execution";
import { RepositoryHealthCheckJob } from "./repository-healthchecks";
import { FilesystemSourceHealthCheckJob, FilesystemSourceRecoveryJob } from "./source-health";

export const sharedJobs = () => [
	new FilesystemSourceHealthCheckJob(),
	new RepositoryHealthCheckJob(),
	new BackupExecutionJob(),
	new FilesystemSourceRecoveryJob(),
];
