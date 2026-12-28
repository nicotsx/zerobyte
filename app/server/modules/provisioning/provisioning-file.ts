import fs from "node:fs/promises";
import path from "node:path";
import { COMPRESSION_MODES, REPOSITORY_BACKENDS, repositoryConfigSchema } from "@zerobyte/core/restic";
import { z } from "zod";
import { isSharedRepositoryBackend } from "@zerobyte/contracts/backup-context";
import { mapRepositoryConfigSecrets } from "~/server/modules/repositories/repository-config-secrets";
import { mapVolumeConfigSecrets } from "~/server/modules/volumes/volume-config-secrets";
import { BACKEND_TYPES, trustedSourceInputSchema, volumeConfigSchema } from "@zerobyte/contracts/volumes";
import { cryptoUtils } from "~/server/utils/crypto";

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
			if (!volume.delete && volume.sourceKind !== "filesystem" && volume.config.backend !== volume.backend) {
				ctx.addIssue({
					code: "custom",
					message: "Volume backend does not match its config",
					path: ["volumes"],
				});
			}
		}
	});

export type ProvisionedResources = z.infer<typeof provisionedResourcesSchema>;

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

export const loadProvisionedResources = async (filePath: string) => {
	const resources = await readProvisionedResourcesFile(filePath);
	for (const repository of resources.repositories) {
		if (!repository.delete)
			repository.config = await mapRepositoryConfigSecrets(repository.config, sealProvisionedSecret);
	}
	for (const volume of resources.volumes) {
		if (!volume.delete && volume.sourceKind !== "filesystem") {
			volume.config = await mapVolumeConfigSecrets(volume.config, sealProvisionedSecret);
		}
	}
	return resources;
};
