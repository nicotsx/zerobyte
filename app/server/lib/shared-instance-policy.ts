import { serverHasRuntimeFeature, sharedControllerBackends } from "~/server/lib/permission-service";
import { BUILT_IN_LOCAL_AGENT_ID } from "@zerobyte/contracts/backup-context";
import { ForbiddenError } from "http-errors-enhanced";
import type { RepositoryConfig } from "@zerobyte/core/restic";
import { config } from "~/server/core/config";
import { cryptoUtils } from "~/server/utils/crypto";

const restrictedOperations = {
	localFilesystem: "Server filesystem access",
	rclone: "Shared rclone configuration",
	configurationImport: "Configuration imports",
	notifications: "Outbound notifications",
	webhooks: "Backup webhooks",
	customResticParams: "Custom Restic parameters",
	devPanel: "Arbitrary Restic commands",
} as const;

function sharedOperationDenial(operation: keyof typeof restrictedOperations) {
	const allowed =
		operation === "rclone" || operation === "devPanel"
			? !config.sharedInstance.enabled
			: serverHasRuntimeFeature(operation);

	if (!allowed) {
		return new ForbiddenError(`${restrictedOperations[operation]} is disabled on shared instances.`);
	}
}

export function assertSharedOperationAllowed(operation: keyof typeof restrictedOperations) {
	const denial = sharedOperationDenial(operation);
	if (denial) throw denial;
}

export function sharedAgentDenial(agentId: string) {
	if (agentId === BUILT_IN_LOCAL_AGENT_ID) return sharedOperationDenial("localFilesystem");
}

export function assertSharedAgentAllowed(agentId: string) {
	const denial = sharedAgentDenial(agentId);
	if (denial) throw denial;
}

type SharedControllerRepository = Extract<RepositoryConfig, { backend: (typeof sharedControllerBackends)[number] }>;

function isSharedControllerRepository(repository: RepositoryConfig): repository is SharedControllerRepository {
	return sharedControllerBackends.some((backend) => backend === repository.backend);
}

export function assertSharedRepositoryAllowed(repository: RepositoryConfig, agentId = BUILT_IN_LOCAL_AGENT_ID) {
	if (!config.sharedInstance.enabled || agentId !== BUILT_IN_LOCAL_AGENT_ID) return;

	if (!isSharedControllerRepository(repository)) {
		throw new ForbiddenError(
			"Shared controllers only support S3 and R2 on approved origins. For folder storage, choose a remote machine.",
		);
	}

	let endpoint: URL;
	try {
		endpoint = new URL(repository.endpoint);
	} catch {
		throw new ForbiddenError("Shared storage endpoints must be explicit HTTPS URLs.");
	}

	const canonicalEndpoint = repository.endpoint === endpoint.origin || repository.endpoint === `${endpoint.origin}/`;
	if (!canonicalEndpoint) throw new ForbiddenError("Shared storage endpoints must be canonical HTTPS origins.");
	if (endpoint.protocol !== "https:") throw new ForbiddenError("Shared storage requires HTTPS.");
	if (!config.sharedInstance.storageOrigins.includes(endpoint.origin)) {
		throw new ForbiddenError("Storage endpoint is not an operator-approved HTTPS origin.");
	}
	if (!serverHasRuntimeFeature("customRepositoryTls") && (repository.insecureTls || repository.cacert)) {
		throw new ForbiddenError("Shared storage requires standard TLS verification without custom certificates.");
	}
	if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(repository.bucket)) {
		throw new ForbiddenError("Shared storage requires a bucket name without paths or URL parameters.");
	}
	if (!repository.accessKeyId.trim() || !repository.secretAccessKey.trim()) {
		throw new ForbiddenError("Shared storage requires explicit tenant credentials.");
	}

	return repository;
}

export async function validateSharedRepositoryExecution(
	repository: RepositoryConfig,
	agentId = BUILT_IN_LOCAL_AGENT_ID,
) {
	const storage = assertSharedRepositoryAllowed(repository, agentId);
	if (!storage) return;

	const [accessKey, secretKey] = await Promise.all([
		cryptoUtils.resolveSecret(storage.accessKeyId),
		cryptoUtils.resolveSecret(storage.secretAccessKey),
	]);
	if (!accessKey.trim() || !secretKey.trim()) {
		throw new ForbiddenError("Shared storage requires explicit tenant credentials.");
	}
}

export function assertSharedBackupOptionsAllowed(schedule: {
	backupWebhooks?: { pre?: unknown; post?: unknown } | null;
	customResticParams?: string[] | null;
}) {
	const { backupWebhooks } = schedule;
	if (backupWebhooks?.pre || backupWebhooks?.post) assertSharedOperationAllowed("webhooks");
	if (schedule.customResticParams?.length) assertSharedOperationAllowed("customResticParams");
}
