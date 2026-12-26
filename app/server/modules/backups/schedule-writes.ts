import { Result } from "effect";
import { repositoryWithAccess } from "~/server/db/repository-access";
import { assertRepositoryAccessUnchanged } from "../repositories/repository-access";
import { and, eq, ne } from "drizzle-orm";
import { BadRequestError, ConflictError, NotFoundError } from "http-errors-enhanced";
import { db } from "../../db/db";
import { backupSchedulesTable, type BackupSchedule, type BackupScheduleInsert, type Repository } from "../../db/schema";
import { asShortId } from "~/server/utils/branded";
import { repositoryQueries } from "./backups.queries";
import type { UpdateBackupScheduleBody } from "./backups.dto";
import { calculateNextRun } from "./backup.helpers";
import { getDeploymentPolicy } from "~/server/execution/deployment-policy";
import { requirePlan } from "~/server/execution/require-plan";

const assertScheduleNameAvailable = (
	tx: Pick<typeof db, "select">,
	organizationId: string,
	name: string,
	exceptId?: number,
) => {
	const existing = tx
		.select({ id: backupSchedulesTable.id })
		.from(backupSchedulesTable)
		.where(
			and(
				eq(backupSchedulesTable.organizationId, organizationId),
				eq(backupSchedulesTable.name, name),
				exceptId === undefined ? undefined : ne(backupSchedulesTable.id, exceptId),
			),
		)
		.get();
	if (existing) throw new ConflictError("A backup schedule with this name already exists");
};

type NewSchedule = Omit<BackupScheduleInsert, "volumeId"> & { volumeId: number | string };

export const insertSchedule = (values: NewSchedule) =>
	db.transaction(
		(tx) => {
			const { organizationId, volumeId, repositoryId } = values;
			const volume = tx.query.volumesTable
				.findFirst({
					where: { organizationId, OR: [{ id: Number(volumeId) }, { shortId: asShortId(String(volumeId)) }] },
					columns: { id: true, organizationId: true, sourceKind: true, agentId: true },
				})
				.sync();
			if (!volume) throw new NotFoundError("Volume not found");

			const repository = repositoryQueries.findByIdOrShortId(repositoryId, organizationId, tx).sync();
			if (!repository) throw new NotFoundError("Repository not found");
			requirePlan(
				getDeploymentPolicy()
					.forSchedule(values.enabled ?? true)
					.backup(organizationId, volume, repository),
			);

			assertScheduleNameAvailable(tx, organizationId, values.name);
			const created = tx
				.insert(backupSchedulesTable)
				.values({ ...values, volumeId: volume.id, repositoryId: repository.id })
				.returning()
				.get();
			if (!created) throw new Error("Failed to create backup schedule");
			return created;
		},
		{ behavior: "immediate" },
	);

export const matchSchedulePrimary = ({ id, organizationId, repositoryId }: BackupSchedule) =>
	and(
		eq(backupSchedulesTable.id, id),
		eq(backupSchedulesTable.organizationId, organizationId),
		eq(backupSchedulesTable.repositoryId, repositoryId),
	);

const scheduleChanged = () =>
	new ConflictError("The backup schedule changed while it was being updated. Reload and try again.");

const assertMirrorsUnchanged = (
	tx: Pick<typeof db, "query">,
	scheduleId: number,
	validated: ReadonlyMap<number, Repository> | undefined,
) => {
	if (!validated) return;
	const current = tx.query.backupScheduleMirrorsTable
		.findMany({ where: { scheduleId }, columns: { id: true } })
		.sync();
	if (current.length !== validated.size || current.some((row) => !validated.has(row.id))) {
		throw new ConflictError("The mirrors changed. Reload the schedule and try again.");
	}
	for (const repository of validated.values()) assertRepositoryAccessUnchanged(repository, tx);
};

const matchesSchedule = (schedule: BackupSchedule) =>
	and(
		matchSchedulePrimary(schedule),
		eq(backupSchedulesTable.enabled, schedule.enabled),
		eq(backupSchedulesTable.cronExpression, schedule.cronExpression),
		eq(backupSchedulesTable.timingRevision, schedule.timingRevision),
	);

type Timing = Pick<BackupSchedule, "enabled" | "cronExpression" | "maxRetries" | "retryDelay" | "repositoryId">;

const timingUpdate = (schedule: BackupSchedule, next: Timing) => {
	if (
		schedule.enabled === next.enabled &&
		schedule.cronExpression === next.cronExpression &&
		schedule.maxRetries === next.maxRetries &&
		schedule.retryDelay === next.retryDelay &&
		schedule.repositoryId === next.repositoryId
	) {
		return {};
	}
	return {
		timingRevision: schedule.timingRevision + 1,
		failureRetryCount: 0,
		nextBackupAt: next.cronExpression ? calculateNextRun(next.cronExpression) : null,
	};
};

const assertSchedulePlacement = (
	tx: Pick<typeof db, "query">,
	schedule: BackupSchedule,
	repository: Repository,
	enabled: boolean,
) => {
	const { organizationId, volumeId } = schedule;
	const volume = tx.query.volumesTable
		.findFirst({
			where: { id: volumeId, organizationId },
			columns: { organizationId: true, sourceKind: true, agentId: true },
		})
		.sync();
	if (!volume) throw new NotFoundError("Volume not found");

	assertRepositoryAccessUnchanged(repository, tx);
	const rules = getDeploymentPolicy().forSchedule(enabled);
	requirePlan(rules.backup(organizationId, volume, repository));
	if (!enabled || schedule.enabled) return;

	const mirrors = tx.query.backupScheduleMirrorsTable
		.findMany({
			where: { scheduleId: schedule.id, enabled: true },
			columns: {},
			with: {
				repository: {
					...repositoryWithAccess,
					columns: { id: true, organizationId: true, name: true, type: true, agentId: true },
				},
			},
		})
		.sync();
	for (const { repository: mirror } of mirrors) {
		const plan = rules.mirror(repository, mirror);
		if (Result.isFailure(plan))
			throw new BadRequestError(`Cannot mirror to ${mirror.name}: ${plan.failure.message}`);
	}
};

type ScheduleEdit = {
	repository: Repository;
	validatedMirrors: ReadonlyMap<number, Repository> | undefined;
	values: Omit<UpdateBackupScheduleBody, "retentionPolicy"> & Partial<Pick<BackupSchedule, "retentionPolicy">>;
};

export const saveScheduleEdit = (schedule: BackupSchedule, { repository, validatedMirrors, values }: ScheduleEdit) =>
	db.transaction(
		(tx) => {
			const { organizationId } = schedule;
			if (values.name !== undefined) assertScheduleNameAvailable(tx, organizationId, values.name, schedule.id);
			const enabled = values.enabled ?? schedule.enabled;
			assertSchedulePlacement(tx, schedule, repository, enabled);
			assertMirrorsUnchanged(tx, schedule.id, validatedMirrors);

			const edit = {
				...values,
				repositoryId: repository.id,
				enabled,
			};
			const updated = tx
				.update(backupSchedulesTable)
				.set({ ...edit, ...timingUpdate(schedule, edit), updatedAt: Date.now() })
				.where(matchesSchedule(schedule))
				.returning()
				.get();
			if (!updated) throw scheduleChanged();
			if (updated.customResticParams?.length) {
				const mirror = tx.query.backupScheduleMirrorsTable
					.findFirst({ where: { scheduleId: schedule.id }, columns: { id: true } })
					.sync();
				if (mirror)
					requirePlan(
						getDeploymentPolicy().configuration.mirrorOptions(repository, updated.customResticParams),
					);
			}
			return updated;
		},
		{ behavior: "immediate" },
	);

export const saveScheduleEnabled = (schedule: BackupSchedule & { repository: Repository }, enabled: boolean) =>
	db.transaction(
		(tx) => {
			if (enabled) assertSchedulePlacement(tx, schedule, schedule.repository, enabled);

			const updated = tx
				.update(backupSchedulesTable)
				.set({
					enabled,
					...timingUpdate(schedule, { ...schedule, enabled }),
					updatedAt: Date.now(),
				})
				.where(matchesSchedule(schedule))
				.returning({ id: backupSchedulesTable.id })
				.get();
			if (!updated) throw scheduleChanged();
		},
		{ behavior: "immediate" },
	);
