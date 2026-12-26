import { assertMaintenanceAllowed, withRepositoryMaintenance } from "./repository-maintenance";
import { repositoryWithAccess, replaceRepositoryAccess } from "~/server/db/repository-access";
import {
	assertAgentAccess,
	assertExpectedAccess,
	assertRepositoryAccessUnchanged,
	assertAccessPermission,
	initialRepositoryAccess,
	validateAccessUpdate,
} from "./repository-access";
import { executionPlanner } from "~/server/execution/planner";
import { requirePlan } from "~/server/execution/require-plan";
import { normalizeRelativePath, validateTrustedRoot } from "../volumes/source-discovery";
import { assertCanManageAgents } from "../agents/agent-authorization";
import type { AuthorizationGrant } from "../auth/authorization-grant";
import { LOCAL_AGENT_ID } from "../agents/constants";
import {
	assertRepositoryOnline,
	withRepositoryRestic,
	snapshotDownload,
	runRepositoryConsole,
} from "~/server/modules/repositories/repository-restic";
import * as os from "node:os";
import nodePath from "node:path";
import { and, eq } from "drizzle-orm";
import {
	BadRequestError,
	ConflictError,
	ForbiddenError,
	InternalServerError,
	NotFoundError,
} from "http-errors-enhanced";
import {
	type CompressionMode,
	type RepositoryConfig,
	type SnapshotInfo,
	type ResticLsResult,
	repositoryConfigSchema,
} from "@zerobyte/core/restic";
import { isPathWithin } from "@zerobyte/core/utils";
import { config as appConfig } from "~/server/core/config";
import { DATABASE_URL, RESTORE_BLOCKED_ROOTS, RESTIC_PASS_FILE } from "~/server/core/constants";
import { serverEvents } from "~/server/core/events";
import { getOrganizationId } from "~/server/core/request-context";
import { logger } from "@zerobyte/core/node";
import { parseRetentionCategories, type RetentionCategory } from "~/server/utils/retention-categories";
import { assertRepositoryExists, repoMutex } from "../../core/repository-mutex";
import { db } from "../../db/db";
import { repositoriesTable, type Repository, type RepositoryInsert } from "../../db/schema";
import { cache, cacheKeys } from "../../utils/cache";
import { runEffectPromise, toMessage } from "../../utils/errors";
import { generateShortId } from "../../utils/id";
import type { DumpPathKind, RestoreSnapshotBody, UpdateRepositoryBody } from "./repositories.dto";
import { prepareSnapshotDump } from "./helpers/dump";
import { emptyRepositoryStats, refreshStoredRepositoryStats } from "./helpers/repository-stats";
import type { ShortId } from "~/server/utils/branded";
import { encryptRepositoryConfig, prepareRepositoryConfigUpdate } from "./repository-config-secrets";
import { presentRepository, presentRepositories } from "./repository-presentation";
import { commands } from "./commands";
import { getScheduleByIdOrShortId } from "../backups/helpers/backup-schedule-lookups";
import { taskStore } from "../tasks/tasks.store";
import { Effect, Semaphore } from "effect";
import { normalizeRequiredName } from "~/server/utils/names";
import { bandwidthFields } from "./repository-bandwidth-fields";
import {
	assertServerOriginalRestoreAllowed,
	assertSourceRestoreAccess,
	sourceOriginalReason,
	planRestoreDestination,
	getSnapshotRestorePlan,
} from "./helpers/restore-plan";

const lsLimiters = new Map<string, Semaphore.Semaphore>();
const RESTORE_TASK_RESOURCE_TYPE = "repository";

const getBlockedRestoreTargets = () => {
	return [
		...RESTORE_BLOCKED_ROOTS,
		DATABASE_URL === ":memory:" ? undefined : nodePath.dirname(nodePath.resolve(DATABASE_URL)),
		nodePath.dirname(nodePath.resolve(RESTIC_PASS_FILE)),
		nodePath.resolve(os.tmpdir()),
		appConfig.provisioningPath ? nodePath.dirname(nodePath.resolve(appConfig.provisioningPath)) : undefined,
	].filter((e) => e !== undefined);
};

const assertAllowedControllerLocalRestoreTarget = (target: string) => {
	const resolvedTarget = nodePath.resolve(target);

	for (const blockedTarget of getBlockedRestoreTargets()) {
		if (isPathWithin(blockedTarget, resolvedTarget)) {
			throw new BadRequestError(
				"Restore target path is not allowed. Restoring to this path could overwrite critical system files or application data.",
			);
		}
	}
};

const getLsLimiter = (repositoryId: string) => {
	let limiter = lsLimiters.get(repositoryId);
	if (!limiter) {
		limiter = Effect.runSync(Semaphore.make(2));
		lsLimiters.set(repositoryId, limiter);
	}
	return limiter;
};

const findActiveRestoreTask = (organizationId: string, repositoryShortId: string, snapshotId: string) => {
	return taskStore.findActiveByResource({
		organizationId,
		kind: "restore",
		resourceType: RESTORE_TASK_RESOURCE_TYPE,
		resourceId: repositoryShortId,
		operationKey: snapshotId,
	});
};

const findActiveDoctorTask = (organizationId: string, repositoryShortId: string) => {
	return taskStore.findActiveByResource({
		organizationId,
		kind: "doctor",
		resourceType: "repository",
		resourceId: repositoryShortId,
	});
};

const findRepository = async (shortId: ShortId) => {
	const organizationId = getOrganizationId();
	return await db.query.repositoriesTable.findFirst({
		...repositoryWithAccess,
		where: {
			AND: [{ shortId: { eq: shortId } }, { organizationId }],
		},
	});
};

const requireRepository = async (shortId: ShortId) => {
	const repository = await findRepository(shortId);
	if (!repository) throw new NotFoundError("Repository not found");
	return repository;
};

const listRepositories = async () => {
	const organizationId = getOrganizationId();
	const repositories = await db.query.repositoriesTable.findMany({
		...repositoryWithAccess,
		where: { organizationId },
	});

	return presentRepositories(repositories);
};

const prepareRepositoryLocation = async (
	organizationId: string,
	agentId: string,
	config: RepositoryConfig,
	uniqueSubdirectory?: string,
): Promise<RepositoryConfig> => {
	if (config.backend !== "local") return config;
	if (agentId === LOCAL_AGENT_ID) {
		if (config.trustedRootId !== undefined) {
			throw new BadRequestError("Repositories on this server use an absolute path, not a trusted root.");
		}
		return uniqueSubdirectory ? { ...config, path: `${config.path}/${uniqueSubdirectory}` } : config;
	}

	await validateTrustedRoot(agentId, config.trustedRootId, organizationId, "repository");
	const path = [normalizeRelativePath(config.path), uniqueSubdirectory].filter(Boolean).join("/");
	return { ...config, path: path || "." };
};

const createRepository = async (
	name: string,
	config: RepositoryConfig,
	compressionMode?: CompressionMode,
	autoCheckEnabled?: boolean,
	agentId: string = LOCAL_AGENT_ID,
	request?: { allowedAgentIds?: string[]; grant: AuthorizationGrant },
) => {
	const organizationId = getOrganizationId();
	const normalizedName = normalizeRequiredName(name);

	if (normalizedName === null) {
		throw new BadRequestError("Repository name cannot be empty");
	}

	const id = Bun.randomUUIDv7();
	const shortId = generateShortId();
	const resolvedCompressionMode = compressionMode ?? "auto";
	const resolvedAutoCheckEnabled = autoCheckEnabled ?? true;
	const bandwidth = bandwidthFields(config);
	const location = await prepareRepositoryLocation(
		organizationId,
		agentId,
		config,
		config.isExistingRepository ? undefined : shortId,
	);
	const encryptedConfig = await encryptRepositoryConfig(location);
	const access = initialRepositoryAccess(organizationId, config.backend, agentId, request?.allowedAgentIds);
	assertRepositoryOnline({ organizationId, agentId, type: config.backend, allowedAgentIds: access });

	const created = db.transaction((tx) => {
		if (request?.allowedAgentIds || access.some((id) => id !== agentId)) {
			if (request?.grant.organizationId !== organizationId) throw new ForbiddenError("Forbidden");
			assertCanManageAgents(request.grant, tx);
		}

		const row = tx
			.insert(repositoriesTable)
			.values({
				id,
				shortId,
				name: normalizedName,
				type: config.backend,
				agentId,
				config: encryptedConfig,
				compressionMode: resolvedCompressionMode,
				autoCheckEnabled: resolvedAutoCheckEnabled,
				status: "unknown",
				...bandwidth,
				organizationId,
			})
			.returning()
			.get();
		if (!row) throw new InternalServerError("Failed to create repository");
		replaceRepositoryAccess(tx, row, access);
		return { ...row, allowedAgentIds: access };
	});

	return repoMutex.withExclusive(created, "createRepository", async () => {
		let error: unknown = null;

		try {
			if (location.isExistingRepository) {
				await runEffectPromise(withRepositoryRestic(created, (ops) => ops.snapshots()));
			} else {
				const initResult = await runEffectPromise(withRepositoryRestic(created, (ops) => ops.init()));
				error = initResult.error;
			}
		} catch (caught) {
			// Rejections (e.g. the machine refusing the path or going offline) must not leave a half-created repository.
			error = caught;
		}

		if (!error) {
			await db
				.update(repositoriesTable)
				.set({ status: "healthy", lastChecked: Date.now(), lastError: null })
				.where(and(eq(repositoriesTable.id, id), eq(repositoriesTable.organizationId, organizationId)));

			return {
				repository: await presentRepository(created),
				status: 201,
			};
		}

		const errorMessage = toMessage(error);
		await db
			.delete(repositoriesTable)
			.where(and(eq(repositoriesTable.id, id), eq(repositoriesTable.organizationId, organizationId)));

		throw new InternalServerError(`Failed to initialize repository: ${errorMessage}`);
	});
};

const getRepository = async (shortId: ShortId) => {
	const repository = await requireRepository(shortId);

	return { repository: await presentRepository(repository) };
};

const refreshRepositoryStats = async (shortId: ShortId) => {
	const repository = await requireRepository(shortId);

	return refreshStoredRepositoryStats(repository);
};

const getRepositoryStats = async (shortId: ShortId) => {
	const repository = await requireRepository(shortId);

	return repository.stats ?? { ...emptyRepositoryStats };
};

const deleteRepository = async (shortId: ShortId) => {
	const repository = await requireRepository(shortId);

	return repoMutex.withExclusive(repository, "deleteRepository", async () => {
		await db
			.delete(repositoriesTable)
			.where(
				and(
					eq(repositoriesTable.id, repository.id),
					eq(repositoriesTable.organizationId, repository.organizationId),
				),
			);

		cache.delByPrefix(cacheKeys.repository.all(repository.id));
	});
};

const loadSnapshots = (repository: Repository, operation: string, backupId?: ShortId) =>
	repoMutex.withShared(repository, operation, () =>
		withRepositoryRestic(repository, (ops) => ops.snapshots(backupId ? { tags: [backupId] } : {})).pipe(
			Effect.tap((snapshots) =>
				Effect.sync(() => cache.set(cacheKeys.repository.snapshots(repository.id, backupId), snapshots)),
			),
		),
	);

const listSnapshots = async (shortId: ShortId, backupId?: ShortId) => {
	const repository = await requireRepository(shortId);

	const cacheKey = cacheKeys.repository.snapshots(repository.id, backupId);
	const cached = cache.get<SnapshotInfo[]>(cacheKey);
	if (cached) {
		return cached;
	}

	return loadSnapshots(repository, "snapshots", backupId);
};

const listSnapshotFiles = async (
	shortId: ShortId,
	snapshotId: string,
	path?: string,
	options?: { offset?: number; limit?: number },
) => {
	const repository = await requireRepository(shortId);

	const offset = options?.offset ?? 0;
	const limit = options?.limit ?? 500;

	const cacheKey = cacheKeys.repository.ls(repository.id, snapshotId, path, offset, limit);
	const cached = cache.get<ResticLsResult>(cacheKey);
	if (cached?.snapshot) {
		return {
			snapshot: cached.snapshot,
			files: cached.nodes,
			offset: cached.pagination.offset,
			limit: cached.pagination.limit,
			total: cached.pagination.total,
			hasMore: cached.pagination.hasMore,
		};
	}

	const limiter = getLsLimiter(repository.id);
	await runEffectPromise(limiter.take(1));

	try {
		return await repoMutex.withShared(repository, `ls:${snapshotId}`, async () => {
			const result = await runEffectPromise(
				withRepositoryRestic(repository, (ops) => ops.ls(snapshotId, path, offset, limit)),
			);

			if (!result.snapshot) {
				throw new NotFoundError("Snapshot not found or empty");
			}

			const response = {
				snapshot: {
					id: result.snapshot.id,
					short_id: result.snapshot.short_id,
					time: result.snapshot.time,
					hostname: result.snapshot.hostname,
					paths: result.snapshot.paths,
				},
				files: result.nodes,
				offset: result.pagination.offset,
				limit: result.pagination.limit,
				total: result.pagination.total,
				hasMore: result.pagination.hasMore,
			};

			cache.set(cacheKey, result);

			return response;
		});
	} finally {
		await runEffectPromise(limiter.release(1));
	}
};

const restoreSnapshot = async (
	shortId: ShortId,
	snapshotId: string,
	options?: Omit<RestoreSnapshotBody, "snapshotId">,
) => {
	const organizationId = getOrganizationId();
	const repository = await requireRepository(shortId);

	assertRepositoryOnline(repository);
	const { targetPath, targetAgentId, targetFolder, ...restoreExecutionOptions } = options ?? {};
	const destination = planRestoreDestination(repository, { targetPath, targetAgentId, targetFolder });
	const snapshot = await getRepositorySnapshot(repository, snapshotId);

	if (destination.kind === "server") {
		assertAllowedControllerLocalRestoreTarget(destination.target);
		if (destination.target === "/") await assertServerOriginalRestoreAllowed(repository, snapshot);
	} else {
		await assertSourceRestoreAccess(repository, snapshot, destination);
		if (destination.kind === "source-original") {
			const { include } = restoreExecutionOptions;
			const paths = include?.length ? include : snapshot.paths;
			const reason = await sourceOriginalReason(destination.agent, paths);
			if (reason) throw new BadRequestError(reason);
			restoreExecutionOptions.include = paths;
		}
	}

	if (findActiveRestoreTask(organizationId, repository.shortId, snapshot.short_id)) {
		throw new ConflictError("A restore is already running for this snapshot");
	}

	assertRepositoryExists(repository);
	return commands.createRestore({ repository, snapshot, destination, options: restoreExecutionOptions }).start();
};

const dumpSnapshot = async (shortId: ShortId, snapshotId: string, path?: string, kind?: DumpPathKind) => {
	const organizationId = getOrganizationId();
	const repository = await requireRepository(shortId);

	const download = snapshotDownload(repository);

	const snapshot = await getRepositorySnapshot(repository, snapshotId);

	return repoMutex.withSharedStream(repository, `dump:${snapshotId}`, async () => {
		assertAgentAccess(repository, LOCAL_AGENT_ID);
		const preparedDump = prepareSnapshotDump({
			snapshotId,
			snapshotPaths: snapshot.paths,
			requestedPath: path,
		});
		const dumpOptions: Parameters<typeof download>[1] = {
			path: preparedDump.path,
		};

		let filename = preparedDump.filename;
		let contentType = "application/x-tar";

		if (path && preparedDump.path !== "/") {
			if (!kind) {
				throw new BadRequestError("Path kind is required when downloading a specific snapshot path");
			}

			if (kind === "file") {
				dumpOptions.archive = false;
				contentType = "application/octet-stream";
				const fileName = nodePath.posix.basename(preparedDump.path);
				if (fileName) {
					filename = fileName;
				}
			}
		}

		const dumpStream = await runEffectPromise(download(preparedDump.snapshotRef, dumpOptions));

		try {
			serverEvents.emit("dump:started", {
				organizationId,
				repositoryId: repository.shortId,
				snapshotId,
				path: preparedDump.path,
				filename,
			});

			return { ...dumpStream, filename, contentType };
		} catch (error) {
			dumpStream.abort();
			throw error;
		}
	});
};

const getRepositorySnapshot = async (repository: Repository, snapshotId: string) => {
	const { shortId } = repository;

	const cacheKey = cacheKeys.repository.snapshots(repository.id);
	let snapshots = cache.get<SnapshotInfo[]>(cacheKey);

	if (!snapshots) {
		snapshots = await loadSnapshots(repository, `snapshot_details:${snapshotId}`);
	}

	const snapshot = snapshots.find((snap) => snap.id === snapshotId || snap.short_id === snapshotId);

	if (!snapshot) {
		void refreshSnapshots(shortId).catch(() => {});

		throw new NotFoundError("Snapshot not found");
	}

	return snapshot;
};

const getSnapshotDetails = async (shortId: ShortId, snapshotId: string) => {
	const repository = await requireRepository(shortId);

	return getRepositorySnapshot(repository, snapshotId);
};

const getSnapshotDetailsWithRestorePlan = async (shortId: ShortId, snapshotId: string) => {
	const repository = await requireRepository(shortId);

	const snapshot = await getRepositorySnapshot(repository, snapshotId);
	const restore = await getSnapshotRestorePlan(repository, snapshot);

	return { snapshot, restore };
};

const checkHealth = async (shortId: ShortId, signal?: AbortSignal) => {
	const existing = await requireRepository(shortId);

	return withRepositoryMaintenance(
		existing,
		"check",
		async (repository) => {
			const { hasErrors, error } = await runEffectPromise(
				withRepositoryRestic(repository, (ops) => ops.check(signal)),
			);
			signal?.throwIfAborted();

			await db
				.update(repositoriesTable)
				.set({
					status: hasErrors ? "error" : "healthy",
					lastChecked: Date.now(),
					lastError: error,
				})
				.where(
					and(
						eq(repositoriesTable.id, repository.id),
						eq(repositoriesTable.organizationId, repository.organizationId),
					),
				);

			return { lastError: error };
		},
		signal,
	);
};

const startDoctor = async (shortId: ShortId) => {
	const organizationId = getOrganizationId();
	const repository = await requireRepository(shortId);

	assertMaintenanceAllowed(repository);
	assertRepositoryOnline(repository);
	const activeDoctorTask = findActiveDoctorTask(organizationId, repository.shortId);
	if (activeDoctorTask) {
		throw new ConflictError("Doctor operation already in progress");
	}

	const command = commands.createDoctor({ repository });

	assertRepositoryExists(repository);
	return command.start();
};

const deleteSnapshot = async (shortId: ShortId, snapshotId: string) => {
	return deleteSnapshots(shortId, [snapshotId]);
};

const deleteSnapshots = async (shortId: ShortId, snapshotIds: string[]) => {
	const repository = await requireRepository(shortId);

	assertRepositoryOnline(repository);
	const command = commands.createDeleteSnapshots({
		repository,
		snapshotIds,
	});

	assertRepositoryExists(repository);
	return command.start();
};

const tagSnapshots = async (
	shortId: ShortId,
	snapshotIds: string[],
	tags: { add?: string[]; remove?: string[]; set?: string[] },
) => {
	const repository = await requireRepository(shortId);

	assertRepositoryOnline(repository);
	const command = commands.createTagSnapshots({
		repository,
		snapshotIds,
		tags,
	});

	assertRepositoryExists(repository);
	return command.start();
};

const refreshSnapshots = async (shortId: ShortId) => {
	const repository = await requireRepository(shortId);

	cache.delByPrefix(cacheKeys.repository.all(repository.id));

	const snapshots = await loadSnapshots(repository, "refresh");

	return {
		message: "Snapshot cache cleared and refreshed",
		count: snapshots.length,
	};
};

type AccessUpdate = { grant: AuthorizationGrant; allowedAgentIds: string[] };

const updateRepository = async (
	shortId: ShortId,
	updates: UpdateRepositoryBody,
	request?: { grant: AuthorizationGrant; signal?: AbortSignal },
) => {
	const existing = await requireRepository(shortId);

	if (updates.expectedUpdatedAt !== undefined && updates.expectedUpdatedAt !== existing.updatedAt) {
		throw new ConflictError("The repository changed. Reload and try again.");
	}
	if (updates.expectedAgentIds) assertExpectedAccess(existing.allowedAgentIds, updates.expectedAgentIds);
	const { allowedAgentIds } = updates;
	if (!allowedAgentIds && !updates.config) return saveRepository(existing, updates);

	let access: AccessUpdate | undefined;
	if (allowedAgentIds) {
		if (request?.grant.organizationId !== existing.organizationId) throw new ForbiddenError("Forbidden");
		assertAccessPermission();
		validateAccessUpdate(db, existing, allowedAgentIds);
		access = { grant: request.grant, allowedAgentIds };
	}

	return repoMutex.withExclusive(
		existing,
		access ? "changeRepositoryAccess" : "changeRepositoryConfig",
		async () => {
			const current = await requireRepository(shortId);
			if (current.id !== existing.id || current.updatedAt !== existing.updatedAt) {
				throw new ConflictError("The repository changed. Reload and try again.");
			}
			assertExpectedAccess(current.allowedAgentIds, existing.allowedAgentIds);
			return saveRepository(current, updates, access);
		},
		request?.signal,
	);
};

const saveRepository = async (
	existing: Repository,
	updates: Omit<UpdateRepositoryBody, "allowedAgentIds" | "expectedAgentIds">,
	access?: AccessUpdate,
) => {
	const configResult = repositoryConfigSchema.safeParse(updates.config ?? existing.config);
	if (!configResult.success) {
		if (updates.config) throw new BadRequestError("Invalid repository configuration");
		throw new InternalServerError("Invalid repository configuration");
	}
	let parsedConfig = configResult.data;
	if (parsedConfig.backend !== existing.type) {
		throw new BadRequestError("Repository backend cannot be changed");
	}

	const existingConfig = repositoryConfigSchema.safeParse(existing.config).data ?? existing.config;

	if (updates.config && parsedConfig.backend === "local" && existingConfig.backend === "local") {
		const locationChanged =
			parsedConfig.path !== existingConfig.path || parsedConfig.trustedRootId !== existingConfig.trustedRootId;

		if (locationChanged) {
			parsedConfig = await prepareRepositoryLocation(existing.organizationId, existing.agentId, parsedConfig);
		}
	}

	const updatePayload: Partial<RepositoryInsert> = {
		updatedAt: Math.max(Date.now(), existing.updatedAt + 1),
		compressionMode: updates.compressionMode,
		autoCheckEnabled: updates.autoCheckEnabled,
	};
	if (updates.name !== undefined) {
		const name = normalizeRequiredName(updates.name);
		if (name === null) throw new BadRequestError("Repository name cannot be empty");
		updatePayload.name = name;
	}

	// Startup uses an empty patch to apply schema defaults to stored configuration.
	const normalizeStoredConfig = Object.keys(updates).length === 0;
	const prepared = updates.config ? await prepareRepositoryConfigUpdate(existingConfig, parsedConfig) : undefined;
	if (prepared || normalizeStoredConfig) {
		updatePayload.config = prepared?.config ?? parsedConfig;
		Object.assign(updatePayload, bandwidthFields(parsedConfig));
	}

	const configChanged = prepared?.changed;
	if (configChanged) {
		if (existing.status !== "pendingInitialization" || parsedConfig.isExistingRepository)
			updatePayload.status = "unknown";
		updatePayload.lastChecked = null;
		updatePayload.lastError = null;
		updatePayload.doctorResult = null;
		updatePayload.stats = null;
		updatePayload.statsUpdatedAt = null;
	}

	const updated = db.transaction(
		(tx) => {
			if (access || updates.config) assertRepositoryAccessUnchanged(existing, tx);
			if (access) {
				assertCanManageAgents(access.grant, tx);
				validateAccessUpdate(tx, existing, access.allowedAgentIds);
				replaceRepositoryAccess(tx, existing, access.allowedAgentIds);
			}
			const row = tx
				.update(repositoriesTable)
				.set(updatePayload)
				.where(
					and(
						eq(repositoriesTable.id, existing.id),
						eq(repositoriesTable.organizationId, existing.organizationId),
						eq(repositoriesTable.agentId, existing.agentId),
						eq(repositoriesTable.updatedAt, existing.updatedAt),
					),
				)
				.returning({ id: repositoriesTable.id })
				.get();
			if (!row) throw new ConflictError("The repository changed. Reload and try again.");
			return tx.query.repositoriesTable.findFirst({ ...repositoryWithAccess, where: { id: row.id } }).sync();
		},
		{ behavior: "immediate" },
	);

	if (!updated) throw new ConflictError("The repository changed. Reload and try again.");

	if (configChanged || access) {
		cache.delByPrefix(cacheKeys.repository.all(existing.id));
	}

	return { repository: await presentRepository(updated) };
};

const unlockRepository = async (shortId: ShortId) => {
	const repository = await requireRepository(shortId);

	return repoMutex.withExclusive(repository, "unlock", () => withRepositoryRestic(repository, (ops) => ops.unlock()));
};

const execResticCommand = async (
	shortId: ShortId,
	command: string,
	args: string[] | undefined,
	onStdout: (line: string) => void,
	onStderr: (line: string) => void,
	signal?: AbortSignal,
) => {
	const organizationId = getOrganizationId();
	const repository = await requireRepository(shortId);
	requirePlan(executionPlanner.serverOperation(repository, "console"));

	return repoMutex.withExclusive(
		repository,
		"execResticCommand",
		() =>
			Effect.gen(function* () {
				const existing = db.query.repositoriesTable
					.findFirst({
						...repositoryWithAccess,
						where: { id: repository.id, organizationId },
					})
					.sync();

				if (!existing) return yield* Effect.fail(new NotFoundError("Repository not found"));
				return yield* runRepositoryConsole(existing, { command, args, onStdout, onStderr, signal });
			}),
		signal,
	);
};

const getRetentionCategories = async (repositoryId: ShortId, scheduleId?: ShortId) => {
	if (!scheduleId) {
		return new Map<string, RetentionCategory[]>();
	}

	try {
		const repository = await findRepository(repositoryId);
		if (!repository) {
			return new Map<string, RetentionCategory[]>();
		}

		const cacheKey = cacheKeys.repository.retention(repository.id, scheduleId);
		const cached = cache.get<Record<string, RetentionCategory[]>>(cacheKey);

		if (cached) {
			return new Map(Object.entries(cached));
		}

		const schedule = await getScheduleByIdOrShortId(scheduleId);

		if (!schedule?.retentionPolicy) {
			return new Map<string, RetentionCategory[]>();
		}

		const policy = schedule.retentionPolicy;
		const dryRunResults = await repoMutex.withShared(repository, "retentionPreview", () =>
			withRepositoryRestic(repository, (ops) =>
				ops.forget(policy, {
					tag: scheduleId,
					dryRun: true,
				}),
			),
		);

		if (!dryRunResults.data) {
			return new Map<string, RetentionCategory[]>();
		}

		const categories = parseRetentionCategories(dryRunResults.data);
		cache.set(cacheKey, Object.fromEntries(categories));

		return categories;
	} catch (error) {
		logger.error(`Failed to get retention categories: ${toMessage(error)}`);
		return new Map<string, RetentionCategory[]>();
	}
};

export const repositoriesService = {
	listRepositories,
	createRepository,
	getRepository,
	getRepositoryStats,
	refreshRepositoryStats,
	deleteRepository,
	updateRepository,
	listSnapshots,
	listSnapshotFiles,
	restoreSnapshot,
	dumpSnapshot,
	getSnapshotDetails,
	getSnapshotDetailsWithRestorePlan,
	checkHealth,
	startDoctor,
	deleteSnapshot,
	deleteSnapshots,
	tagSnapshots,
	refreshSnapshots,
	execResticCommand,
	getRetentionCategories,
	unlockRepository,
};
