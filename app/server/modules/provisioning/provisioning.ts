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
import { withRepositoryRestic } from "../repositories/repository-restic";
import { executionPlanner, type SourcePlacement } from "~/server/execution/planner";
import { Result } from "effect";
import { isSharedRepositoryBackend } from "@zerobyte/contracts/backup-context";
import { enrolledRepositoryAgents } from "../repositories/repository-access";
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
import { runEffectPromise, toMessage } from "~/server/utils/errors";
import { generateShortId } from "~/server/utils/id";

const envSecretPrefix = "env://";
const fileSecretPrefix = "file://";

const provisionedRepositorySchema = z.object({
	id: z.string().min(1),
	organizationId: z.string().min(1),
	name: z.string().min(1),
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
		version: z.literal(1).default(1),
		repositories: z.array(provisionedRepositorySchema).default([]),
		volumes: z.array(provisionedVolumeSchema).default([]),
	})
	.superRefine((value, ctx) => {
		const repositoryIds = new Set<string>();
		for (const repository of value.repositories) {
			const key = `${repository.organizationId}:${repository.id}`;
			if (repositoryIds.has(key)) {
				ctx.addIssue({
					code: "custom",
					message: `Duplicate provisioned repository id for organization ${repository.organizationId}: ${repository.id}`,
					path: ["repositories"],
				});
			}
			repositoryIds.add(key);
			if (repository.delete) continue;
			if (repository.backend !== repository.config.backend) {
				ctx.addIssue({
					code: "custom",
					message: "Repository backend does not match its config",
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

const needsInitialization = (repository: Repository) =>
	!repository.config.isExistingRepository && repository.status === "unknown" && repository.lastChecked === null;

const initializeRepository = async (repository: Repository) => {
	const result = await runEffectPromise(withRepositoryRestic(repository, (ops) => ops.init())).catch((error) => ({
		success: false,
		error,
	}));
	const error = result.success ? null : toMessage(result.error ?? "Repository initialization failed");
	await db
		.update(repositoriesTable)
		.set({
			status: error ? "error" : "healthy",
			lastChecked: Date.now(),
			lastError: error,
			updatedAt: Date.now(),
		})
		.where(eq(repositoriesTable.id, repository.id));
	if (error) logger.error(`Provisioned repository ${repository.name} failed to initialize: ${error}`);
};

const resolveProvisionedAccess = (repository: ProvisionedRepository, existing?: Repository) => {
	if (!isSharedRepositoryBackend(repository.backend)) return [LOCAL_AGENT_ID];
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

const syncProvisionedRepositories = async (changes: Awaited<ReturnType<typeof planProvisionedRepositories>>) => {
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
						.set({ ...values, updatedAt: Date.now() })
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
							status: "unknown",
						})
						.returning()
						.get();

			replaceRepositoryAccess(tx, row, allowedAgentIds);
			return { ...row, allowedAgentIds };
		});

		if (!needsInitialization(saved)) continue;
		await initializeRepository(saved);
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

export const prepareProvisionedVolumes = async (filePath?: string) => {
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
	const changes = await planProvisionedRepositories(resources.repositories, sources);

	for (const repository of resources.repositories) {
		if (!repository.delete) repository.config = await encryptProvisionedRepositoryConfig(repository.config);
	}
	for (const volume of resources.volumes) {
		if (!volume.delete && volume.sourceKind !== "filesystem") {
			volume.config = await encryptProvisionedVolumeConfig(volume.config);
		}
	}

	await syncProvisionedVolumes(resources.volumes);
	return async () => {
		await syncProvisionedRepositories(changes);

		logger.info(
			`Synchronized ${resources.repositories.length} provisioned repositor${resources.repositories.length === 1 ? "y" : "ies"} and ${resources.volumes.length} provisioned volume${resources.volumes.length === 1 ? "" : "s"}`,
		);
	};
};

export const syncProvisionedResources = async (filePath?: string) => {
	const provisionRepositories = await prepareProvisionedVolumes(filePath);
	await provisionRepositories?.();
};
