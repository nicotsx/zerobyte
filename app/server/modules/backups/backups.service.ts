import { repositoryWithAccess } from "~/server/db/repository-access";
import { assertRepositoryAccessUnchanged } from "../repositories/repository-access";
import { insertSchedule, matchSchedulePrimary, saveScheduleEdit, saveScheduleEnabled } from "./schedule-writes";
import { and, eq, inArray, lt } from "drizzle-orm";
import { NotFoundError, BadRequestError, ConflictError } from "http-errors-enhanced";
import { getMirrorCredentialConflict, getMirrorIncompatibility } from "~/server/utils/backend-compatibility";
import { generateShortId } from "~/server/utils/id";
import { getOrganizationId } from "~/server/core/request-context";
import { asShortId, type ShortId } from "~/server/utils/branded";
import { validateCustomResticParams } from "@zerobyte/core/restic/server";
import { db } from "../../db/db";
import {
	type BackupSchedule,
	type Repository,
	backupScheduleMirrorsTable,
	backupScheduleNotificationsTable,
	backupSchedulesTable,
} from "../../db/schema";
import { calculateNextRun, validateScheduleTiming } from "./backup.helpers";
import { mirrorQueries, repositoryQueries, scheduleQueries } from "./backups.queries";
import type { CreateBackupScheduleBody, UpdateBackupScheduleBody, UpdateScheduleMirrorsBody } from "./backups.dto";
import { handleValidationResult, validateBackupExecution } from "./helpers/backup-lifecycle";
import { getScheduleByIdOrShortId } from "./helpers/backup-schedule-lookups";
import { commands } from "./commands";
import { createBackupCommand } from "./commands/backup-command";
import { taskStore } from "../tasks/tasks.store";
import type { ParsedTask } from "~/schemas/tasks";
import { getDeploymentPolicy } from "~/server/execution/deployment-policy";
import { getExecutionPlanner } from "~/server/execution/planner";
import { requirePlan } from "~/server/execution/require-plan";
import { presentRepositories } from "../repositories/repository-presentation";
import { assertRepositoryOnline, assertRepositoryTargetsOnline } from "../repositories/repository-restic";
import { presentBackupSchedule, presentBackupSchedules } from "./backup-presentation";

const BACKUP_TASK_RESOURCE_TYPE = "backup_schedule";
const RESTART_BACKUP_ERROR = "Zerobyte was restarted during the last scheduled backup";

const normalizeRetentionPolicy = (retentionPolicy: CreateBackupScheduleBody["retentionPolicy"]) => {
	if (retentionPolicy !== undefined && Object.keys(retentionPolicy).length === 0) {
		return null;
	}

	return retentionPolicy;
};

const listSchedules = async () => {
	const organizationId = getOrganizationId();
	const schedules = await db.query.backupSchedulesTable.findMany({
		where: { organizationId },
		with: { volume: true, repository: repositoryWithAccess },
		orderBy: { sortOrder: "asc", id: "asc" },
	});

	const completeSchedules = schedules.filter(
		(
			schedule,
		): schedule is typeof schedule & {
			volume: NonNullable<typeof schedule.volume>;
			repository: NonNullable<typeof schedule.repository>;
		} => schedule.volume !== null && schedule.repository !== null,
	);

	const presentedSchedules = await presentBackupSchedules(completeSchedules);
	if (presentedSchedules.length === 0) {
		return [];
	}

	const scheduleIds = presentedSchedules.map((schedule) => schedule.id);

	const [notifications, mirrors] = await Promise.all([
		db.query.backupScheduleNotificationsTable.findMany({
			where: { scheduleId: { in: scheduleIds } },
			with: { destination: { columns: { organizationId: true, name: true } } },
		}),
		db.query.backupScheduleMirrorsTable.findMany({
			where: { scheduleId: { in: scheduleIds } },
			with: { repository: { columns: { shortId: true, name: true } } },
		}),
	]);

	return presentedSchedules.map((schedule) => ({
		...schedule,
		notifications: notifications
			.filter(
				(assignment) =>
					assignment.scheduleId === schedule.id && assignment.destination.organizationId === organizationId,
			)
			.map((assignment) => ({ destinationId: assignment.destinationId, name: assignment.destination.name })),
		mirrors: mirrors
			.filter((mirror) => mirror.scheduleId === schedule.id)
			.map((mirror) => ({ repositoryId: mirror.repository.shortId, name: mirror.repository.name })),
	}));
};

const createSchedule = async (data: CreateBackupScheduleBody) => {
	const organizationId = getOrganizationId();
	const error = validateScheduleTiming(data);
	if (error) {
		throw new BadRequestError(error);
	}

	if (data.customResticParams && data.customResticParams.length > 0) {
		const paramError = validateCustomResticParams(data.customResticParams);
		if (paramError) throw new BadRequestError(paramError);
	}

	const nextBackupAt = data.cronExpression ? calculateNextRun(data.cronExpression) : null;
	const retentionPolicy = normalizeRetentionPolicy(data.retentionPolicy);

	const values = {
		name: data.name,
		volumeId: data.volumeId,
		repositoryId: data.repositoryId,
		enabled: data.enabled,
		cronExpression: data.cronExpression,
		retentionPolicy: retentionPolicy ?? null,
		excludePatterns: data.excludePatterns ?? [],
		excludeIfPresent: data.excludeIfPresent ?? [],
		includePaths: data.includePaths ?? [],
		includePatterns: data.includePatterns ?? [],
		oneFileSystem: data.oneFileSystem,
		customResticParams: data.customResticParams ?? [],
		compressionMode: data.compressionMode ?? null,
		backupWebhooks: data.backupWebhooks ?? null,
		nextBackupAt,
		shortId: generateShortId(),
		maxRetries: data.maxRetries,
		retryDelay: data.retryDelay,
		organizationId,
	};
	return insertSchedule(values);
};

const primaryChanged = () => new ConflictError("The primary repository changed. Reload the schedule and try again.");

const assertMirrorCompatible = async (source: Repository, mirror: Repository, enabled: boolean) => {
	const reason = await getMirrorIncompatibility(source, mirror, { enabled });
	if (reason) throw new BadRequestError(`Cannot mirror to ${mirror.name}: ${reason}`);
};

type ScheduleWithRepository = BackupSchedule & { repository: Repository };

const validatePrimaryChange = async (schedule: ScheduleWithRepository, repository: Repository) => {
	if (repository.id === schedule.repositoryId) return;
	const mirrors = readMirrors(db, schedule.id);
	if (mirrors.length && repository.agentId !== schedule.repository.agentId) {
		throw new BadRequestError("Remove the mirrors before changing the repository machine, then add them again.");
	}
	await Promise.all(mirrors.map((mirror) => assertMirrorCompatible(repository, mirror.repository, mirror.enabled)));
	return new Map(mirrors.map((mirror) => [mirror.id, mirror.repository]));
};

const prepareScheduleEdit = async (schedule: ScheduleWithRepository, data: UpdateBackupScheduleBody) => {
	const { organizationId } = schedule;
	const enabled = data.enabled ?? schedule.enabled;

	const error = validateScheduleTiming({
		cronExpression: data.cronExpression,
		enabled,
	});

	if (error) {
		throw new BadRequestError(error);
	}

	if (data.customResticParams && data.customResticParams.length > 0) {
		const paramError = validateCustomResticParams(data.customResticParams);
		if (paramError) throw new BadRequestError(paramError);
	}

	const repository = await repositoryQueries.findByIdOrShortId(data.repositoryId, organizationId);
	if (!repository) {
		throw new NotFoundError("Repository not found");
	}

	const validatedMirrors = await validatePrimaryChange(schedule, repository);
	return {
		repository,
		validatedMirrors,
		values: {
			...data,
			retentionPolicy: normalizeRetentionPolicy(data.retentionPolicy),
		},
	};
};

const updateSchedule = async (scheduleIdOrShortId: number | string, data: UpdateBackupScheduleBody) => {
	const schedule = await getScheduleByIdOrShortId(scheduleIdOrShortId);
	const edit = await prepareScheduleEdit(schedule, data);
	return saveScheduleEdit(schedule, edit);
};

const setScheduleEnabled = async (scheduleIdOrShortId: number | string, enabled: boolean) => {
	const schedule = await getScheduleByIdOrShortId(scheduleIdOrShortId);
	const error = validateScheduleTiming({ cronExpression: schedule.cronExpression, enabled });
	if (error) throw new BadRequestError(error);

	saveScheduleEnabled(schedule, enabled);
};

const deleteSchedule = async (scheduleIdOrShortId: number | string) => {
	const organizationId = getOrganizationId();
	const schedule = await getScheduleByIdOrShortId(scheduleIdOrShortId);

	await db
		.delete(backupSchedulesTable)
		.where(and(eq(backupSchedulesTable.id, schedule.id), eq(backupSchedulesTable.organizationId, organizationId)));
};

const getScheduleForVolume = async (volumeIdOrShortId: number | string) => {
	const organizationId = getOrganizationId();
	const volume = await db.query.volumesTable.findFirst({
		where: {
			AND: [
				{
					OR: [{ id: Number(volumeIdOrShortId) }, { shortId: { eq: asShortId(String(volumeIdOrShortId)) } }],
				},
				{ organizationId },
			],
		},
		columns: { id: true },
	});

	if (!volume) {
		return null;
	}

	const schedule = await db.query.backupSchedulesTable.findFirst({
		where: {
			AND: [{ volumeId: volume.id }, { organizationId }],
		},
		with: { volume: true, repository: repositoryWithAccess },
	});

	if (!schedule || !schedule.volume || !schedule.repository) {
		return null;
	}

	return await presentBackupSchedule(schedule);
};

const readMirrors = (database: Pick<typeof db, "query">, scheduleId: number) =>
	database.query.backupScheduleMirrorsTable
		.findMany({ where: { scheduleId }, with: { repository: repositoryWithAccess } })
		.sync();

const getMirrors = async (scheduleIdOrShortId: number | string) => {
	const schedule = await getScheduleByIdOrShortId(scheduleIdOrShortId);

	return presentMirrors(schedule, readMirrors(db, schedule.id));
};

const presentMirrors = async (schedule: BackupSchedule, mirrors: ReturnType<typeof readMirrors>) => {
	const mirrorRepositoryIds = mirrors.map((mirror) => mirror.repository.shortId);
	const latestTasks = taskStore.findLatestFinishedByResources(
		{
			organizationId: schedule.organizationId,
			kind: "mirrorSync",
			resourceType: "backup_schedule",
			resourceId: schedule.shortId,
		},
		mirrorRepositoryIds,
	);
	const latestTasksByRepository = new Map(latestTasks.map((task) => [task.operationKey, task]));

	const repositories = await presentRepositories(mirrors.map((mirror) => mirror.repository));

	return mirrors.map((mirror, index) => {
		const latestTask = latestTasksByRepository.get(mirror.repository.shortId);
		const lastSyncTask = latestTask
			? {
					id: latestTask.id,
					status: latestTask.status,
					error: latestTask.error,
					finishedAt: latestTask.finishedAt,
				}
			: null;

		return {
			id: mirror.id,
			scheduleId: schedule.shortId,
			repositoryId: mirror.repository.shortId,
			enabled: mirror.enabled,
			lastSyncTask,
			createdAt: mirror.createdAt,
			repository: repositories[index],
		};
	});
};

const updateMirrors = async (scheduleIdOrShortId: number | string, data: UpdateScheduleMirrorsBody) => {
	const organizationId = getOrganizationId();
	const schedule = await getScheduleByIdOrShortId(scheduleIdOrShortId);

	const normalizedMirrors = await Promise.all(
		data.mirrors.map(async (mirror) => {
			const repo = await repositoryQueries.findByIdOrShortId(mirror.repositoryId, organizationId);
			if (!repo) {
				throw new NotFoundError(`Repository ${mirror.repositoryId} not found`);
			}

			await assertMirrorCompatible(schedule.repository, repo, mirror.enabled);
			return { scheduleId: schedule.id, repositoryId: repo.id, enabled: mirror.enabled, repository: repo };
		}),
	);

	if (new Set(normalizedMirrors.map((mirror) => mirror.repositoryId)).size !== normalizedMirrors.length) {
		throw new BadRequestError("Duplicate mirror repository");
	}

	const saved = db.transaction(
		(tx) => {
			const current = tx
				.select({ customResticParams: backupSchedulesTable.customResticParams })
				.from(backupSchedulesTable)
				.where(matchSchedulePrimary(schedule))
				.get();
			if (!current) throw primaryChanged();
			assertRepositoryAccessUnchanged(schedule.repository, tx);

			tx.delete(backupScheduleMirrorsTable).where(eq(backupScheduleMirrorsTable.scheduleId, schedule.id)).run();
			if (normalizedMirrors.length) {
				requirePlan(
					getDeploymentPolicy().configuration.mirrorOptions(schedule.repository, current.customResticParams),
				);
				const values = normalizedMirrors.map(({ repository, ...mirror }) => {
					assertRepositoryAccessUnchanged(repository, tx);
					return mirror;
				});
				tx.insert(backupScheduleMirrorsTable).values(values).run();
			}
			return readMirrors(tx, schedule.id);
		},
		{ behavior: "immediate" },
	);

	return presentMirrors(schedule, saved);
};

const getMirrorCompatibility = async (scheduleIdOrShortId: number | string) => {
	const organizationId = getOrganizationId();
	const schedule = await getScheduleByIdOrShortId(scheduleIdOrShortId);

	const allRepositories = await db.query.repositoriesTable.findMany({
		...repositoryWithAccess,
		where: { organizationId },
	});
	const repos = allRepositories.filter((repo) => repo.id !== schedule.repositoryId);

	return Promise.all(
		repos.map(async (repo) => {
			const reason = await getMirrorIncompatibility(schedule.repository, repo, {
				params: schedule.customResticParams,
			});
			return { repositoryId: repo.shortId, compatible: reason === null, reason };
		}),
	);
};

const reorderSchedules = async (scheduleShortIds: ShortId[]) => {
	const organizationId = getOrganizationId();
	const uniqueIds = new Set(scheduleShortIds);
	if (uniqueIds.size !== scheduleShortIds.length) {
		throw new BadRequestError("Duplicate schedule IDs in reorder request");
	}

	const existingSchedules = await db.query.backupSchedulesTable.findMany({
		where: { organizationId },
		columns: { id: true, shortId: true },
	});

	const shortIdToId = new Map(existingSchedules.map((s) => [s.shortId, s.id]));

	const scheduleIds: number[] = [];
	for (const shortId of scheduleShortIds) {
		const id = shortIdToId.get(shortId);
		if (id === undefined) {
			throw new NotFoundError(`Backup schedule with short ID ${shortId} not found`);
		}
		scheduleIds.push(id);
	}

	db.transaction((tx) => {
		const now = Date.now();
		for (const [index, scheduleId] of scheduleIds.entries()) {
			tx.update(backupSchedulesTable)
				.set({ sortOrder: index, updatedAt: now })
				.where(
					and(
						eq(backupSchedulesTable.id, scheduleId),
						eq(backupSchedulesTable.organizationId, organizationId),
					),
				)
				.run();
		}
	});
};

const cleanupOrphanedSchedules = async () => {
	const schedules = await db.query.backupSchedulesTable.findMany({
		with: { volume: true, repository: repositoryWithAccess },
		columns: { id: true },
	});

	const orphanScheduleIds = schedules
		.filter((schedule) => schedule.volume === null || schedule.repository === null)
		.map((schedule) => schedule.id);

	if (orphanScheduleIds.length === 0) {
		return { deletedSchedules: 0 };
	}

	db.transaction((tx) => {
		tx.delete(backupScheduleNotificationsTable)
			.where(inArray(backupScheduleNotificationsTable.scheduleId, orphanScheduleIds))
			.run();

		tx.delete(backupScheduleMirrorsTable)
			.where(inArray(backupScheduleMirrorsTable.scheduleId, orphanScheduleIds))
			.run();

		tx.delete(backupSchedulesTable).where(inArray(backupSchedulesTable.id, orphanScheduleIds)).run();
	});

	return { deletedSchedules: orphanScheduleIds.length };
};

const startBackup = async (scheduleId: number, manual: boolean, signal?: AbortSignal) => {
	const organizationId = getOrganizationId();
	const activeBackup = taskStore
		.listActive({ organizationId, kind: "backup", resourceType: BACKUP_TASK_RESOURCE_TYPE })
		.find((task) => task.input.kind === "backup" && task.input.scheduleId === scheduleId);
	if (activeBackup) {
		throw new ConflictError("Backup is already running for this schedule");
	}

	const result = await validateBackupExecution(scheduleId, manual);
	if (signal?.aborted) return;

	if (result.type !== "success") {
		if (result.type === "failure" && manual) {
			throw result.error;
		}

		return handleValidationResult(scheduleId, result, manual);
	}

	const { context: ctx } = result;
	return createBackupCommand({ context: ctx, manual, shutdownSignal: signal }).start();
};

const executeBackup = async (scheduleId: number, manual = false) => {
	const started = await startBackup(scheduleId, manual);
	if (!started) return;

	return { taskId: started.taskId, status: started.status };
};

const runScheduledBackup = async (scheduleId: number, signal: AbortSignal) => {
	const started = await startBackup(scheduleId, false, signal);
	await started?.completion;
};

const getSchedulesToExecute = async () => {
	const organizationId = getOrganizationId();
	return scheduleQueries.findExecutable(organizationId);
};

const getInterruptedBackupScheduleIds = (staleTasks: ParsedTask[]) => {
	const backupTaskScheduleIds = new Set<number>();
	const retryableScheduledTaskScheduleIds = new Set<number>();

	for (const task of staleTasks) {
		if (task.kind !== "backup" || task.resourceType !== BACKUP_TASK_RESOURCE_TYPE) {
			continue;
		}

		if (task.input.kind !== "backup") {
			continue;
		}

		const scheduleId = task.input.scheduleId;

		backupTaskScheduleIds.add(scheduleId);
		if (!task.input.manual && !task.cancellationRequested) {
			retryableScheduledTaskScheduleIds.add(scheduleId);
		}
	}

	return { backupTaskScheduleIds, retryableScheduledTaskScheduleIds };
};

const recoverInterruptedBackups = (
	tx: Pick<typeof db, "update">,
	staleTasks: ParsedTask[],
	bootstrapStartedAt?: number,
) => {
	const { backupTaskScheduleIds, retryableScheduledTaskScheduleIds } = getInterruptedBackupScheduleIds(staleTasks);
	const now = Date.now();
	const recoveryConditions = [eq(backupSchedulesTable.lastBackupStatus, "in_progress")];
	if (bootstrapStartedAt !== undefined) {
		recoveryConditions.push(lt(backupSchedulesTable.updatedAt, bootstrapStartedAt));
	}

	const recoveredSchedules = tx
		.update(backupSchedulesTable)
		.set({
			lastBackupStatus: "warning",
			lastBackupError: RESTART_BACKUP_ERROR,
			updatedAt: now,
		})
		.where(and(...recoveryConditions))
		.returning()
		.all();

	const recoveredScheduleIds = new Set<number>();
	const retryScheduleIds = new Set<number>();

	for (const schedule of recoveredSchedules) {
		recoveredScheduleIds.add(schedule.id);

		if (schedule.enabled && schedule.cronExpression && !backupTaskScheduleIds.has(schedule.id)) {
			retryScheduleIds.add(schedule.id);
		}
	}

	for (const scheduleId of retryableScheduledTaskScheduleIds) {
		if (recoveredScheduleIds.has(scheduleId)) {
			retryScheduleIds.add(scheduleId);
		}
	}

	const retryScheduleIdList = [...retryScheduleIds];

	if (retryScheduleIdList.length > 0) {
		tx.update(backupSchedulesTable)
			.set({
				nextBackupAt: null,
				updatedAt: now,
			})
			.where(
				and(
					inArray(backupSchedulesTable.id, retryScheduleIdList),
					eq(backupSchedulesTable.lastBackupStatus, "warning"),
				),
			)
			.run();
	}
};

const getMirrorContext = async (scheduleIdOrShortId: number | string, mirrorShortId: ShortId) => {
	const organizationId = getOrganizationId();
	const schedule = await getScheduleByIdOrShortId(scheduleIdOrShortId);

	const mirrorRepository = await db.query.repositoriesTable.findFirst({
		...repositoryWithAccess,
		where: {
			shortId: mirrorShortId,
			organizationId,
		},
	});

	if (!mirrorRepository) {
		throw new NotFoundError("Mirror repository not found");
	}

	const mirror = await mirrorQueries.findByScheduleAndRepository(schedule.id, mirrorRepository.id);

	if (!mirror) {
		throw new NotFoundError("Mirror not found for this schedule");
	}

	const plan = {
		organizationId,
		scheduleId: schedule.id,
		scheduleShortId: schedule.shortId,
		targetDisplayName: schedule.name,
		sourceRepository: schedule.repository,
		mirrorRepository,
	};
	return { schedule, plan };
};

const startMirrorSync = async (
	scheduleIdOrShortId: number | string,
	mirrorShortId: ShortId,
	snapshotIds?: string[],
) => {
	const { schedule, plan } = await getMirrorContext(scheduleIdOrShortId, mirrorShortId);
	const { sourceRepository, mirrorRepository } = plan;
	const targets = requirePlan(
		getExecutionPlanner().mirror(sourceRepository, mirrorRepository, schedule.customResticParams),
	);
	const reason = await getMirrorCredentialConflict(sourceRepository, mirrorRepository);
	if (reason) throw new BadRequestError(reason);
	assertRepositoryTargetsOnline(targets, sourceRepository.type);

	return commands
		.createMirrorSync({
			...plan,
			retentionPolicy: schedule.retentionPolicy,
			customResticParams: schedule.customResticParams ?? [],
			trigger: "manual",
			snapshotIds,
		})
		.start();
};

const startMirrorStatus = async (scheduleIdOrShortId: number | string, mirrorShortId: ShortId) => {
	const { plan } = await getMirrorContext(scheduleIdOrShortId, mirrorShortId);
	assertRepositoryOnline(plan.sourceRepository);
	assertRepositoryOnline(plan.mirrorRepository);
	return commands.createMirrorStatus(plan).start();
};

const runForget = async (scheduleId: number, repositoryId?: string) => {
	const organizationId = getOrganizationId();
	const schedule = await scheduleQueries.findById(scheduleId, organizationId);
	if (!schedule) {
		throw new NotFoundError("Backup schedule not found");
	}

	const retentionPolicy = schedule.retentionPolicy;
	if (!retentionPolicy) {
		throw new BadRequestError("No retention policy configured for this schedule");
	}

	const targetRepositoryId = repositoryId ?? schedule.repositoryId;
	const repository = await repositoryQueries.findById(targetRepositoryId, organizationId);
	if (!repository) {
		throw new NotFoundError("Repository not found");
	}

	assertRepositoryOnline(repository);

	const plan = {
		organizationId,
		scheduleId: schedule.id,
		scheduleShortId: schedule.shortId,
		targetDisplayName: schedule.name,
		repository,
		retentionPolicy,
		trigger: "manual" as const,
	};
	return commands.createForget(plan).start();
};

export const backupsService = {
	listSchedules,
	createSchedule,
	updateSchedule,
	setScheduleEnabled,
	deleteSchedule,
	getScheduleForVolume,
	getMirrors,
	updateMirrors,
	getMirrorCompatibility,
	reorderSchedules,
	cleanupOrphanedSchedules,
	validateBackupExecution,
	executeBackup,
	runScheduledBackup,
	getSchedulesToExecute,
	recoverInterruptedBackups,
	runForget,
	startMirrorSync,
	startMirrorStatus,
};
