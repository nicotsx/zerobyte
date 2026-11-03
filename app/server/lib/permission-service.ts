import type { BackendType } from "@zerobyte/contracts/volumes";
import type { RepositoryBackend } from "@zerobyte/core/restic";
import { RUNTIME_FEATURES, type RuntimeFeature } from "~/lib/permission-policy";
import { config } from "~/server/core/config";
import type { SystemCapabilities } from "~/server/core/capabilities";

const sharedRestrictions = {
	localFilesystem: false,
	configurationImport: false,
	notifications: false,
	webhooks: false,
	customResticParams: false,
	customRepositoryTls: false,
	ssoManagement: false,
	remoteVolumeBackends: false,
} satisfies Partial<Record<RuntimeFeature, false>>;

export const getInstanceFeatures = (): Record<RuntimeFeature, boolean> => {
	const runtimeFeatures = RUNTIME_FEATURES[config.runtime];

	return {
		...runtimeFeatures,
		remoteAgents: runtimeFeatures.remoteAgents && config.flags.enableRemoteAgents,
		...(config.sharedInstance.enabled && sharedRestrictions),
	};
};

export function serverHasRuntimeFeature(feature: RuntimeFeature) {
	return getInstanceFeatures()[feature];
}

export const sharedControllerBackends = ["s3", "r2"] as const;

export function getStorageBackends({ sysAdmin, rclone }: SystemCapabilities) {
	const features = getInstanceFeatures();
	const volumeBackends: BackendType[] = [];
	const repositoryBackends: RepositoryBackend[] = [];

	// A folder can live on a remote agent even when the controller has no filesystem access.
	if (features.localFilesystem || features.remoteAgents) repositoryBackends.push("local");
	if (features.localFilesystem) volumeBackends.push("directory");

	if (config.sharedInstance.enabled) {
		if (config.sharedInstance.storageOrigins.length) repositoryBackends.push(...sharedControllerBackends);
	} else {
		repositoryBackends.push("s3", "r2", "gcs", "azure", "sftp", "rest");
	}

	if (features.remoteVolumeBackends) {
		if (sysAdmin) volumeBackends.push("nfs", "smb", "webdav", "sftp");
		if (sysAdmin && rclone) volumeBackends.push("rclone");
		if (rclone) repositoryBackends.push("rclone");
	}

	return { volumeBackends, repositoryBackends };
}
