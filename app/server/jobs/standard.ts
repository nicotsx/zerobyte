import { CleanupDanglingVolumeMountsJob } from "./cleanup-dangling";
import { sharedJobs } from "./shared";
import { ManagedVolumeHealthCheckJob, VolumeAutoRemountJob } from "./source-health";

export const standardJobs = () => [
	new CleanupDanglingVolumeMountsJob(),
	new ManagedVolumeHealthCheckJob(),
	new VolumeAutoRemountJob(),
	...sharedJobs(),
];
