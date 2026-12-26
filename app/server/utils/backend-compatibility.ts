import { Result } from "effect";
import { getDeploymentPolicy } from "~/server/execution/deployment-policy";
import type { RepositoryConfig } from "@zerobyte/core/restic";
import { cryptoUtils } from "./crypto";

type BackendConflictGroup = "s3" | "gcs" | "azure" | "rest" | "sftp" | null;

const sftpIncompatibilityReason =
	"SFTP mirroring requires matching private keys and SSH settings (port, host verification, and legacy RSA)";

const getBackendConflictGroup = (backend: string): BackendConflictGroup => {
	switch (backend) {
		case "s3":
		case "r2":
			return "s3";
		case "gcs":
			return "gcs";
		case "azure":
			return "azure";
		case "rest":
			return "rest";
		case "sftp":
			return "sftp";
		case "local":
		case "rclone":
			return null;
		default:
			return null;
	}
};

const hasCompatibleCredentials = async (
	group: NonNullable<BackendConflictGroup>,
	config1: RepositoryConfig,
	config2: RepositoryConfig,
) => {
	switch (group) {
		case "s3": {
			if (
				(config1.backend === "s3" || config1.backend === "r2") &&
				(config2.backend === "s3" || config2.backend === "r2")
			) {
				const accessKey1 = await cryptoUtils.resolveSecret(config1.accessKeyId);
				const secretKey1 = await cryptoUtils.resolveSecret(config1.secretAccessKey);

				const accessKey2 = await cryptoUtils.resolveSecret(config2.accessKeyId);
				const secretKey2 = await cryptoUtils.resolveSecret(config2.secretAccessKey);

				return accessKey1 === accessKey2 && secretKey1 === secretKey2;
			}
			return false;
		}
		case "gcs": {
			if (config1.backend === "gcs" && config2.backend === "gcs") {
				const credentials1 = await cryptoUtils.resolveSecret(config1.credentialsJson);
				const credentials2 = await cryptoUtils.resolveSecret(config2.credentialsJson);

				return credentials1 === credentials2 && config1.projectId === config2.projectId;
			}
			return false;
		}
		case "azure": {
			if (config1.backend === "azure" && config2.backend === "azure") {
				const config1Accountkey = await cryptoUtils.resolveSecret(config1.accountKey);
				const config2Accountkey = await cryptoUtils.resolveSecret(config2.accountKey);

				return config1.accountName === config2.accountName && config1Accountkey === config2Accountkey;
			}
			return false;
		}
		case "rest": {
			if (config1.backend === "rest" && config2.backend === "rest") {
				if (!config1.username && !config2.username && !config1.password && !config2.password) {
					return true;
				}

				const config1Username = await cryptoUtils.resolveSecret(config1.username || "");
				const config1Password = await cryptoUtils.resolveSecret(config1.password || "");
				const config2Username = await cryptoUtils.resolveSecret(config2.username || "");
				const config2Password = await cryptoUtils.resolveSecret(config2.password || "");

				return config1Username === config2Username && config1Password === config2Password;
			}
			return false;
		}
		case "sftp": {
			if (config1.backend === "sftp" && config2.backend === "sftp") {
				const key1 = await cryptoUtils.resolveSecret(config1.privateKey);
				const key2 = await cryptoUtils.resolveSecret(config2.privateKey);
				const normalizeKey = (key: string) => {
					const normalized = key.replace(/\r\n/g, "\n");

					return normalized.endsWith("\n") ? normalized : `${normalized}\n`;
				};

				if (normalizeKey(key1) !== normalizeKey(key2)) {
					return false;
				}

				const skipHostKeyCheck1 = config1.skipHostKeyCheck ?? false;
				const skipHostKeyCheck2 = config2.skipHostKeyCheck ?? false;

				if (
					(config1.port ?? 22) !== (config2.port ?? 22) ||
					skipHostKeyCheck1 !== skipHostKeyCheck2 ||
					(config1.allowLegacySshRsa ?? false) !== (config2.allowLegacySshRsa ?? false)
				) {
					return false;
				}

				return skipHostKeyCheck1 || (config1.knownHosts || "") === (config2.knownHosts || "");
			}
			return false;
		}
		default:
			return false;
	}
};

type MirrorRepository = {
	id: string;
	organizationId: string;
	agentId: string;
	allowedAgentIds: readonly string[];
	config: RepositoryConfig;
};

// The machine running Restic must be able to open both repositories with the same process environment.
export const getMirrorIncompatibility = async (
	source: MirrorRepository,
	mirror: MirrorRepository,
	{ enabled = true, params }: { enabled?: boolean; params?: string[] | null } = {},
): Promise<string | null> => {
	const plan = getDeploymentPolicy()
		.forSchedule(enabled)
		.mirror({ ...source, type: source.config.backend }, { ...mirror, type: mirror.config.backend }, params);
	if (Result.isFailure(plan)) return plan.failure.message;
	return getMirrorCredentialConflict(source, mirror);
};

export const getMirrorCredentialConflict = async (
	source: MirrorRepository,
	mirror: MirrorRepository,
): Promise<string | null> => {
	const group = getBackendConflictGroup(source.config.backend);
	if (!group || group !== getBackendConflictGroup(mirror.config.backend)) return null;

	if (group === "s3") {
		const sourceRegion = source.config.backend === "s3" ? source.config.region : undefined;
		const mirrorRegion = mirror.config.backend === "s3" ? mirror.config.region : undefined;
		if (sourceRegion !== mirrorRegion) return "S3 and R2 mirror copies require matching signing region overrides";
	}

	if (await hasCompatibleCredentials(group, source.config, mirror.config)) return null;
	return group === "sftp"
		? sftpIncompatibilityReason
		: `Both use ${group.toUpperCase()} backends with different credentials`;
};
