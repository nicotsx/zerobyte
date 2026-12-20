import { repositoryWithAccess } from "~/server/db/repository-access";
import { and, eq } from "drizzle-orm";
import { BadRequestError, ConflictError, InternalServerError, NotFoundError } from "http-errors-enhanced";
import { db } from "../../db/db";
import { readVolume } from "../../db/volume";
import { volumesTable } from "../../db/schema";
import { runEffectPromise, toMessage } from "../../utils/errors";
import { generateShortId } from "../../utils/id";
import type { StatFs } from "@zerobyte/core/filesystem";
import { executionPlanner } from "~/server/execution/planner";
import { requirePlan } from "~/server/execution/require-plan";
import { LOCAL_AGENT_ID } from "../agents/constants";
import { testVolumeConnection } from "./volume-host/operations";
import { Effect, Result } from "effect";
import type { CreateVolumeBody, UpdateVolumeBody } from "./volume.dto";
import { logger } from "@zerobyte/core/node";
import { findVolume } from "./volume-queries";
import { volumeLifecycle, runVolumeBackendOperation } from "./volume-lifecycle";
import { serverEvents } from "../../core/events";
import type { Volume } from "../../db/schema";
import { volumeConfigSchema, type BackendConfig } from "@zerobyte/contracts/volumes";
import { getOrganizationId } from "~/server/core/request-context";
import { type ShortId } from "~/server/utils/branded";
import { normalizeRequiredName } from "~/server/utils/names";
import { withVolumeOperation } from "./volume-activity";
import { decryptVolumeConfig, encryptVolumeConfig, prepareVolumeConfigUpdate } from "./volume-config-secrets";
import { assembleVolumeExecutionSource, probeSource, runFilesystemCommand } from "./volume-execution-source";
import {
	listSourceMachines as querySourceMachines,
	normalizeRelativePath,
	validateTrustedRoot,
} from "./source-discovery";

const { mountVolume, unmountVolume, checkHealth, ensureHealthyVolume } = volumeLifecycle;

const listVolumes = async () => {
	const organizationId = getOrganizationId();
	const volumes = await db.query.volumesTable.findMany({
		where: { organizationId: organizationId },
		orderBy: { id: "asc" },
	});

	return volumes;
};

const preflightTrustedFilesystemSource = async (
	agentId: string,
	trustedRootId: string,
	relativePath: string,
	organizationId: string,
	signal?: AbortSignal,
) => {
	await validateTrustedRoot(agentId, trustedRootId, organizationId);

	await runEffectPromise(probeSource(agentId, organizationId, { rootId: trustedRootId, relativePath }), { signal });
};

const assertVolumeNameAvailable = async (name: string, organizationId: string, excludeId?: number) => {
	const existing = await db.query.volumesTable.findFirst({
		where: {
			AND: [{ name }, { organizationId }, ...(excludeId === undefined ? [] : [{ NOT: { id: excludeId } }])],
		},
	});

	if (existing) {
		throw new ConflictError("A source with this name already exists");
	}
};

const createVolume = async (body: CreateVolumeBody, signal?: AbortSignal) => {
	const organizationId = getOrganizationId();
	const normalizedName = normalizeRequiredName(body.name);

	if (normalizedName === null) {
		throw new BadRequestError("Volume name cannot be empty");
	}

	await assertVolumeNameAvailable(normalizedName, organizationId);

	const shortId = generateShortId();
	if (body.sourceKind === "filesystem") {
		const relativePath = normalizeRelativePath(body.relativePath);
		await preflightTrustedFilesystemSource(body.agentId, body.trustedRootId, relativePath, organizationId, signal);
		const [created] = await db
			.insert(volumesTable)
			.values({
				shortId,
				name: normalizedName,
				config: null,
				type: null,
				agentId: body.agentId,
				sourceKind: "filesystem",
				trustedRootId: body.trustedRootId,
				relativePath,
				status: "mounted",
				autoRemount: false,
				organizationId,
			})
			.returning();

		if (!created) {
			throw new InternalServerError("Failed to create filesystem source");
		}
		return { volume: readVolume(created), status: 201 };
	}

	requirePlan(executionPlanner.source({ organizationId, sourceKind: "managed", agentId: LOCAL_AGENT_ID }));
	const backendConfig = body.config;
	const encryptedConfig = await encryptVolumeConfig(backendConfig);

	const [created] = await db
		.insert(volumesTable)
		.values({
			shortId,
			name: normalizedName,
			config: encryptedConfig,
			type: backendConfig.backend,
			agentId: LOCAL_AGENT_ID,
			organizationId,
			sourceKind: "managed",
		})
		.returning();

	if (!created) {
		throw new InternalServerError("Failed to create volume");
	}

	const volume = readVolume(created);
	const { error, status } = await runVolumeBackendOperation(volume, "mount");

	const [refreshed] = await db
		.update(volumesTable)
		.set({ status, lastError: error ?? null, lastHealthCheck: Date.now() })
		.where(and(eq(volumesTable.id, created.id), eq(volumesTable.organizationId, organizationId)))
		.returning();

	return { volume: refreshed ? readVolume(refreshed) : volume, status: 201 };
};

const deleteVolume = async (shortId: ShortId) => {
	const organizationId = getOrganizationId();
	const volume = await findVolume(shortId);

	if (!volume) {
		throw new NotFoundError("Volume not found");
	}

	if (volume.sourceKind !== "filesystem") {
		await runVolumeBackendOperation(volume, "unmount");
	}
	await db
		.delete(volumesTable)
		.where(and(eq(volumesTable.id, volume.id), eq(volumesTable.organizationId, organizationId)));
};

const getVolume = async (shortId: ShortId, signal?: AbortSignal) => {
	const volume = await findVolume(shortId);

	if (!volume) {
		throw new NotFoundError("Volume not found");
	}

	let statfs: Partial<StatFs> = {};
	if (volume.sourceKind === "managed" && volume.status === "mounted") {
		const organizationId = getOrganizationId();
		statfs = await runEffectPromise(
			probeSource(volume.agentId, organizationId, assembleVolumeExecutionSource(volume)).pipe(
				Effect.timeout("1 second"),
				Effect.catch((error) => {
					logger.warn(`Failed to get statfs for volume ${volume.name}: ${toMessage(error)}`);
					return Effect.succeed({});
				}),
			),
			{ signal },
		);
	}

	return { volume, statfs };
};

type VolumeUpdate = UpdateVolumeBody & { name: string };

const updateFilesystemVolume = async (
	existing: Extract<Volume, { sourceKind: "filesystem" }>,
	data: VolumeUpdate,
	signal?: AbortSignal,
) => {
	if (data.config !== undefined || data.autoRemount !== undefined)
		throw new BadRequestError("Filesystem sources cannot have managed backend fields");

	const agentId = data.agentId ?? existing.agentId;
	const trustedRootId = data.trustedRootId ?? existing.trustedRootId;
	const relativePath = normalizeRelativePath(data.relativePath ?? existing.relativePath);
	const locationChanged =
		agentId !== existing.agentId ||
		trustedRootId !== existing.trustedRootId ||
		relativePath !== existing.relativePath;

	if (locationChanged) {
		await preflightTrustedFilesystemSource(agentId, trustedRootId, relativePath, existing.organizationId, signal);
	}

	return db.transaction(
		(tx) => {
			if (agentId !== existing.agentId) {
				const schedules = tx.query.backupSchedulesTable
					.findMany({
						where: { organizationId: existing.organizationId, volumeId: existing.id },
						columns: { name: true },
						with: {
							repository: {
								...repositoryWithAccess,
								columns: { agentId: true, type: true, organizationId: true },
							},
						},
					})
					.sync();
				const moved = { ...existing, agentId };
				const incompatible = schedules.filter(({ repository }) =>
					Result.isFailure(executionPlanner.backup(existing.organizationId, moved, repository)),
				);
				if (incompatible.length) {
					throw new BadRequestError(
						`Choose compatible repositories for these backup jobs before moving the source: ${incompatible.map(({ name }) => name).join(", ")}.`,
					);
				}
			}

			const updatedAt = Date.now();
			const updated = tx
				.update(volumesTable)
				.set({
					name: data.name,
					agentId,
					trustedRootId,
					relativePath,
					updatedAt,
					status: locationChanged ? "mounted" : undefined,
					lastError: locationChanged ? null : undefined,
					lastHealthCheck: locationChanged ? updatedAt : undefined,
				})
				.where(
					and(
						eq(volumesTable.id, existing.id),
						eq(volumesTable.organizationId, existing.organizationId),
						eq(volumesTable.agentId, existing.agentId),
					),
				)
				.returning()
				.get();

			if (!updated) throw new ConflictError("The source changed. Reload and try again.");

			return { volume: readVolume(updated) };
		},
		{ behavior: "immediate" },
	);
};

const updateManagedVolume = async (existing: Extract<Volume, { sourceKind: "managed" }>, data: VolumeUpdate) => {
	if (data.agentId !== undefined || data.trustedRootId !== undefined || data.relativePath !== undefined)
		throw new BadRequestError("Managed volumes cannot have trusted filesystem locations");

	const parsedConfig = volumeConfigSchema.safeParse(data.config ?? existing.config);
	if (!parsedConfig.success) throw new BadRequestError("Invalid volume configuration");

	const preparedConfig = data.config
		? await prepareVolumeConfigUpdate(existing.config, parsedConfig.data)
		: { config: existing.config, changed: false };
	const config = preparedConfig.config;
	const configChanged = preparedConfig.changed;
	if (configChanged) {
		await runVolumeBackendOperation(existing, "unmount");
	}

	const [updated] = await db
		.update(volumesTable)
		.set({
			name: data.name,
			config,
			type: config.backend,
			autoRemount: data.autoRemount ?? existing.autoRemount,
			updatedAt: Date.now(),
		})
		.where(and(eq(volumesTable.id, existing.id), eq(volumesTable.organizationId, existing.organizationId)))
		.returning();

	if (!updated) throw new InternalServerError("Failed to update volume");

	let volume = readVolume(updated);

	if (configChanged) {
		const { error, status } = await runVolumeBackendOperation(volume, "mount");
		const [refreshed] = await db
			.update(volumesTable)
			.set({ status, lastError: error ?? null, lastHealthCheck: Date.now() })
			.where(and(eq(volumesTable.id, existing.id), eq(volumesTable.organizationId, existing.organizationId)))
			.returning();

		if (refreshed) volume = readVolume(refreshed);

		serverEvents.emit("volume:updated", { organizationId: existing.organizationId, volumeName: updated.name });
	}

	return { volume };
};

const updateVolume = async (shortId: ShortId, data: UpdateVolumeBody, signal?: AbortSignal) => {
	const existing = await findVolume(shortId);
	if (!existing) throw new NotFoundError("Volume not found");

	const name = normalizeRequiredName(data.name ?? existing.name);
	if (name === null) throw new BadRequestError("Volume name cannot be empty");
	await assertVolumeNameAvailable(name, existing.organizationId, existing.id);

	return existing.sourceKind === "filesystem"
		? updateFilesystemVolume(existing, { ...data, name }, signal)
		: updateManagedVolume(existing, { ...data, name });
};

const testConnection = async (backendConfig: BackendConfig, shortId?: ShortId) => {
	let config: BackendConfig;
	if (shortId) {
		const existing = await findVolume(shortId);
		if (!existing) throw new NotFoundError("Volume not found");
		if (existing.sourceKind !== "managed") throw new BadRequestError("Only managed sources can be tested");

		({ config } = await prepareVolumeConfigUpdate(existing.config, backendConfig));
	} else {
		config = await encryptVolumeConfig(backendConfig);
	}

	const resolvedConfig = await decryptVolumeConfig(config);
	return await Effect.runPromise(testVolumeConnection(resolvedConfig));
};

const DEFAULT_PAGE_SIZE = 500;

const listFiles = async (
	shortId: ShortId,
	subPath?: string,
	offset: number = 0,
	limit: number = DEFAULT_PAGE_SIZE,
	signal?: AbortSignal,
) => {
	const volume = await findVolume(shortId);

	if (!volume) {
		throw new NotFoundError("Volume not found");
	}

	if (volume.sourceKind === "managed" && volume.status !== "mounted") {
		throw new InternalServerError("Volume is not mounted");
	}

	const command = await runEffectPromise(
		runFilesystemCommand(volume.agentId, getOrganizationId(), {
			name: "filesystem.listFiles",
			source: assembleVolumeExecutionSource(volume),
			subPath,
			offset,
			limit,
		}),
		{ signal },
	);

	return command.result;
};

const browseFilesystem = async (agentId: string, rootId: string, browsePath: string, signal?: AbortSignal) => {
	const organizationId = getOrganizationId();

	await validateTrustedRoot(agentId, rootId, organizationId, "browse");

	const relativePath = normalizeRelativePath(browsePath);
	const reference = { rootId, relativePath };

	const command = await runEffectPromise(
		runFilesystemCommand(agentId, organizationId, { name: "filesystem.browse", source: reference }),
		{ signal },
	);

	return command.result;
};

const listSourceMachines = async () => {
	const organizationId = getOrganizationId();
	return querySourceMachines(organizationId);
};

const trackVolumeOperation = <Args extends unknown[], Result>(operation: (...args: Args) => Promise<Result>) => {
	return (...args: Args) => withVolumeOperation(getOrganizationId(), () => operation(...args));
};

export const volumeService = {
	listVolumes,
	createVolume: trackVolumeOperation(createVolume),
	mountVolume: trackVolumeOperation(mountVolume),
	deleteVolume: trackVolumeOperation(deleteVolume),
	getVolume,
	updateVolume: trackVolumeOperation(updateVolume),
	testConnection,
	unmountVolume: trackVolumeOperation(unmountVolume),
	checkHealth: trackVolumeOperation(checkHealth),
	ensureHealthyVolume: trackVolumeOperation(ensureHealthyVolume),
	listFiles,
	browseFilesystem,
	listSourceMachines,
	validateTrustedRoot,
};
