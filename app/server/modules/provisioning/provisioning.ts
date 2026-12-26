import { toMessage } from "~/server/utils/errors";
import { repositoryWithAccess, replaceRepositoryAccess } from "~/server/db/repository-access";
import fs from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import {
	COMPRESSION_MODES,
	REPOSITORY_BACKENDS,
	repositoryConfigSchema,
	type RepositoryConfig,
} from "@zerobyte/core/restic";
import { logger } from "@zerobyte/core/node";
import { z } from "zod";
import { executionPlanner, type SourcePlacement } from "~/server/execution/planner";
import { Result } from "effect";
import { isSharedRepositoryBackend } from "@zerobyte/contracts/backup-context";
import { enrolledRepositoryAgents, validateRepositoryAccess } from "../repositories/repository-access";
import { db } from "~/server/db/db";
import { repositoriesTable, volumesTable, type Repository, type VolumeInsert } from "~/server/db/schema";
import { LOCAL_AGENT_ID } from "~/server/modules/agents/constants";
import { mapRepositoryConfigSecrets } from "~/server/modules/repositories/repository-config-secrets";
import { mapVolumeConfigSecrets } from "~/server/modules/volumes/volume-config-secrets";
import {
	BACKEND_TYPES,
	trustedSourceInputSchema,
	volumeConfigSchema,
	type BackendConfig,
} from "@zerobyte/contracts/volumes";
import { cryptoUtils } from "~/server/utils/crypto";
import { generateShortId } from "~/server/utils/id";

const envSecretPrefix = "env://";
const fileSecretPrefix = "file://";

const provisionedRepositorySchema = z.object({
	id: z.string().min(1),
	organizationId: z.string().min(1),
	name: z.string().min(1),
	allowedAgentIds: z.array(z.string().min(1)).min(1).optional(),
	agentId: z.never().optional(),
	compressionMode: z.enum(COMPRESSION_MODES).optional(),
	autoCheckEnabled: z.boolean().default(true),
	config: repositoryConfigSchema,
	backend: z.enum(REPOSITORY_BACKENDS),
	delete: z.boolean().default(false),
});
type ProvisionedRepository = z.infer<typeof provisionedRepositorySchema>;

const provisionedManagedVolumeSchema = z.object({
	id: z.string().min(1),
	organizationId: z.string().min(1),
	name: z.string().min(1),
	autoRemount: z.boolean().default(true),
	config: volumeConfigSchema,
	delete: z.boolean().default(false),
	backend: z.enum(BACKEND_TYPES),
	sourceKind: z.literal("managed").optional(),
});
const provisionedTrustedVolumeSchema = trustedSourceInputSchema.extend({
	id: z.string().min(1),
	organizationId: z.string().min(1),
	name: z.string().min(1),
	delete: z.boolean().default(false),
});
const provisionedVolumeSchema = z.union([provisionedManagedVolumeSchema, provisionedTrustedVolumeSchema]);
type ProvisionedVolume = z.infer<typeof provisionedVolumeSchema>;

export const provisionedResourcesSchema = z
	.object({
		version: z.literal([1, 2]).default(1),
		repositories: z.array(provisionedRepositorySchema).default([]),
		volumes: z.array(provisionedVolumeSchema).default([]),
	})
	.superRefine((value, ctx) => {
		const repositoryIds = new Set<string>();
		for (const [index, repository] of value.repositories.entries()) {
			const key = `${repository.organizationId}:${repository.id}`;
			if (repositoryIds.has(key)) {
				ctx.addIssue({
					code: "custom",
					message: `Duplicate provisioned repository id for organization ${repository.organizationId}: ${repository.id}`,
					path: ["repositories"],
				});
			}
			repositoryIds.add(key);
			if (repository.allowedAgentIds && value.version === 1) {
				ctx.addIssue({
					code: "custom",
					message: "allowedAgentIds requires provisioning file version 2",
					path: ["repositories", index, "allowedAgentIds"],
				});
			}
			if (repository.delete) continue;
			if (repository.backend !== repository.config.backend) {
				ctx.addIssue({
					code: "custom",
					message: "Repository backend does not match its config",
					path: ["repositories"],
				});
			}
			if (repository.allowedAgentIds && !isSharedRepositoryBackend(repository.backend)) {
				ctx.addIssue({
					code: "custom",
					message: "Only network repositories support shared access",
					path: ["repositories"],
				});
			}
		}

		const volumeIds = new Set<string>();
		for (const volume of value.volumes) {
			const key = `${volume.organizationId}:${volume.id}`;
			if (volumeIds.has(key)) {
				ctx.addIssue({
					code: "custom",
					message: `Duplicate provisioned volume id for organization ${volume.organizationId}: ${volume.id}`,
					path: ["volumes"],
				});
			}
			volumeIds.add(key);
		}
	});

type ProvisionedResources = z.infer<typeof provisionedResourcesSchema>;

export const readProvisionedResourcesFile = async (filePath: string): Promise<ProvisionedResources> => {
	const content = await fs.readFile(filePath, "utf-8");
	const parsed = JSON.parse(content) as unknown;

	return provisionedResourcesSchema.parse(parsed);
};

const resolveProvisioningSecret = async (value: string): Promise<string> => {
	if (!value) {
		return value;
	}

	if (value.startsWith(envSecretPrefix)) {
		const name = value.slice(envSecretPrefix.length);
		if (!name) {
			throw new Error("Provisioned env secret reference is missing a variable name");
		}

		const resolved = process.env[name];
		if (resolved === undefined) {
			throw new Error(`Environment variable not set: ${name}`);
		}

		return resolved;
	}

	if (value.startsWith(fileSecretPrefix)) {
		const secretName = value.slice(fileSecretPrefix.length).replace(/^\/+/, "");
		if (!secretName) {
			throw new Error("Provisioned file secret reference is missing a secret name");
		}
		if (secretName.includes("/") || secretName.includes("\\") || secretName.includes("\0")) {
			throw new Error("Provisioned file secret reference must be a single path segment");
		}

		const secretPath = path.join("/run/secrets", secretName);
		const content = await fs.readFile(secretPath, "utf-8").catch(() => {
			throw new Error(`Provisioned secret file not found: ${secretPath}`);
		});
		return content.trimEnd();
	}

	return value;
};

const sealProvisionedSecret = async (value: string): Promise<string> => {
	const resolved = await resolveProvisioningSecret(value);
	return cryptoUtils.sealSecret(resolved);
};

const encryptProvisionedRepositoryConfig = async (config: RepositoryConfig): Promise<RepositoryConfig> => {
	return await mapRepositoryConfigSecrets(config, sealProvisionedSecret);
};

const encryptProvisionedVolumeConfig = async (config: BackendConfig): Promise<BackendConfig> => {
	return await mapVolumeConfigSecrets(config, sealProvisionedSecret);
};

const resolveProvisionedAccess = (repository: ProvisionedRepository, existing?: Repository) => {
	if (!isSharedRepositoryBackend(repository.backend)) return [LOCAL_AGENT_ID];
	if (repository.allowedAgentIds) {
		validateRepositoryAccess(
			repository.organizationId,
			repository.backend,
			repository.allowedAgentIds,
			existing?.allowedAgentIds,
		);
		return repository.allowedAgentIds;
	}
	if (existing && isSharedRepositoryBackend(existing.type)) return existing.allowedAgentIds;
	return enrolledRepositoryAgents(repository.organizationId);
};

const planProvisionedRepositories = async (repositories: ProvisionedRepository[], sources: SourcePlacement[]) => {
	const existingRepositories = await db.query.repositoriesTable.findMany({
		...repositoryWithAccess,
		where: { provisioningId: { isNotNull: true } },
	});
	const byId = new Map(existingRepositories.map((row) => [row.provisioningId, row]));
	const changes = repositories.map((repository) => {
		const provisioningId = `provisioned:${repository.organizationId}:${repository.id}`;
		const existing = byId.get(provisioningId);
		const allowedAgentIds = repository.delete ? [] : resolveProvisionedAccess(repository, existing);
		return { repository, provisioningId, existing, allowedAgentIds };
	});
	const placements = changes
		.filter(({ repository }) => !repository.delete)
		.map(({ repository, allowedAgentIds }) => ({
			organizationId: repository.organizationId,
			agentId: LOCAL_AGENT_ID,
			type: repository.backend,
			allowedAgentIds,
		}));
	const plan = executionPlanner.preflight(sources, placements);
	if (Result.isFailure(plan)) throw plan.failure;
	return changes;
};

const syncProvisionedRepositories = async (
	changes: Awaited<ReturnType<typeof planProvisionedRepositories>>,
	pending: Repository[],
) => {
	for (const { repository, provisioningId, existing, allowedAgentIds } of changes) {
		if (repository.delete) {
			await db.delete(repositoriesTable).where(eq(repositoriesTable.provisioningId, provisioningId));
			continue;
		}

		const values = {
			name: repository.name,
			agentId: LOCAL_AGENT_ID,
			type: repository.backend,
			config: repository.config,
			compressionMode: repository.compressionMode,
			autoCheckEnabled: repository.autoCheckEnabled,
			organizationId: repository.organizationId,
		};

		const saved = db.transaction((tx) => {
			const row = existing
				? tx
						.update(repositoriesTable)
						.set({
							...values,
							updatedAt: Date.now(),
							status:
								existing.status === "pendingInitialization" && repository.config.isExistingRepository
									? "unknown"
									: undefined,
						})
						.where(eq(repositoriesTable.id, existing.id))
						.returning()
						.get()
				: tx
						.insert(repositoriesTable)
						.values({
							...values,
							id: Bun.randomUUIDv7(),
							provisioningId,
							shortId: generateShortId(),
							status: repository.config.isExistingRepository ? "unknown" : "pendingInitialization",
						})
						.returning()
						.get();

			replaceRepositoryAccess(tx, row, allowedAgentIds, {
				explicitlyProvisioned: repository.allowedAgentIds !== undefined,
			});
			return { ...row, allowedAgentIds };
		});
		if (saved.status === "pendingInitialization") pending.push(saved);
	}
};

const syncProvisionedVolumes = async (volumes: ProvisionedVolume[]) => {
	const existingVolumes = await db.query.volumesTable.findMany({
		where: { AND: [{ provisioningId: { isNotNull: true } }] },
	});

	for (const volume of volumes) {
		const provisioningId = `provisioned:${volume.organizationId}:${volume.id}`;

		if (volume.delete) {
			await db.delete(volumesTable).where(eq(volumesTable.provisioningId, provisioningId));
			continue;
		}

		const existing = existingVolumes.find((v) => v.provisioningId === provisioningId);
		const values: Omit<VolumeInsert, "shortId"> = {
			name: volume.name,
			organizationId: volume.organizationId,
			updatedAt: Date.now(),
			...(volume.sourceKind === "filesystem"
				? {
						sourceKind: "filesystem",
						type: null,
						config: null,
						autoRemount: false,
						agentId: volume.agentId,
						trustedRootId: volume.trustedRootId,
						relativePath: volume.relativePath,
						status: "mounted",
					}
				: {
						sourceKind: "managed",
						type: volume.backend,
						config: volume.config,
						autoRemount: volume.autoRemount,
						agentId: LOCAL_AGENT_ID,
						trustedRootId: null,
						relativePath: null,
						status:
							existing?.sourceKind === "managed"
								? existing.status
								: volume.autoRemount
									? "mounted"
									: "unmounted",
					}),
		};

		if (existing) {
			await db.update(volumesTable).set(values).where(eq(volumesTable.id, existing.id));
		} else {
			await db.insert(volumesTable).values({ ...values, shortId: generateShortId(), provisioningId });
		}
	}
};

export const syncProvisionedResources = async (filePath?: string, pending: Repository[] = []) => {
	if (!filePath) {
		return;
	}

	const resources = await readProvisionedResourcesFile(filePath);
	const sources = resources.volumes
		.filter((volume) => !volume.delete)
		.map((volume): SourcePlacement =>
			volume.sourceKind === "filesystem"
				? volume
				: {
						organizationId: volume.organizationId,
						agentId: LOCAL_AGENT_ID,
						sourceKind: "managed",
					},
		);
	for (const repository of resources.repositories) {
		if (!repository.delete) repository.config = await encryptProvisionedRepositoryConfig(repository.config);
	}
	for (const volume of resources.volumes) {
		if (!volume.delete && volume.sourceKind !== "filesystem") {
			volume.config = await encryptProvisionedVolumeConfig(volume.config);
		}
	}

	const changes = await planProvisionedRepositories(resources.repositories, sources);
	const results = await Promise.allSettled([
		syncProvisionedVolumes(resources.volumes),
		syncProvisionedRepositories(changes, pending),
	]);
	const failures = results.filter((result) => result.status === "rejected");
	if (failures.length === 1) throw failures[0]!.reason;
	if (failures.length > 1) {
		const errors = failures.map((failure) => failure.reason);
		throw new AggregateError(errors, errors.map(toMessage).join("; "));
	}

	logger.info(
		`Synchronized ${resources.repositories.length} provisioned repositor${resources.repositories.length === 1 ? "y" : "ies"} and ${resources.volumes.length} provisioned volume${resources.volumes.length === 1 ? "" : "s"}`,
	);
};

export const syncStartupResources = async (filePath?: string) => {
	const pending: Repository[] = [];
	await syncProvisionedResources(filePath, pending).catch((error) => {
		logger.error(`Provisioning sync failed: ${toMessage(error)}`);
	});
	return pending;
};
