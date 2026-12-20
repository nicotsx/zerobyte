import { assertRepositoryAccessUnchanged } from "../repositories/repository-access";
import { and, eq, ne } from "drizzle-orm";
import { ConflictError, NotFoundError } from "http-errors-enhanced";
import { db } from "../../db/db";
import { backupSchedulesTable, type BackupSchedule, type BackupScheduleInsert, type Repository } from "../../db/schema";
import { asShortId } from "~/server/utils/branded";
import { repositoryQueries } from "./backups.queries";
import type { UpdateBackupScheduleBody } from "./backups.dto";
import { calculateNextRun } from "./backup.helpers";
import { executionPlanner } from "~/server/execution/planner";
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
			requirePlan(executionPlanner.backup(organizationId, volume, repository));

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
	validated: Set<number> | undefined,
) => {
	if (!validated) return;
	const current = tx.query.backupScheduleMirrorsTable
		.findMany({ where: { scheduleId }, columns: { id: true } })
		.sync();
	if (current.length !== validated.size || current.some((row) => !validated.has(row.id))) {
		throw new ConflictError("The mirrors changed. Reload the schedule and try again.");
	}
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

type ScheduleEdit = {
	repository: Repository;
	validatedMirrors: Set<number> | undefined;
	values: Omit<UpdateBackupScheduleBody, "retentionPolicy"> & Partial<Pick<BackupSchedule, "retentionPolicy">>;
};

export const saveScheduleEdit = (schedule: BackupSchedule, { repository, validatedMirrors, values }: ScheduleEdit) =>
	db.transaction(
		(tx) => {
			const { organizationId } = schedule;
			if (values.name !== undefined) assertScheduleNameAvailable(tx, organizationId, values.name, schedule.id);
			const volume = tx.query.volumesTable
				.findFirst({
					where: { id: schedule.volumeId, organizationId },
					columns: { organizationId: true, sourceKind: true, agentId: true },
				})
				.sync();
			if (!volume) throw new NotFoundError("Volume not found");
			requirePlan(executionPlanner.backup(organizationId, volume, repository));

			assertRepositoryAccessUnchanged(repository, tx);
			assertMirrorsUnchanged(tx, schedule.id, validatedMirrors);

			const edit = {
				...values,
				repositoryId: repository.id,
				enabled: values.enabled ?? schedule.enabled,
			};
			const updated = tx
				.update(backupSchedulesTable)
				.set({ ...edit, ...timingUpdate(schedule, edit), updatedAt: Date.now() })
				.where(matchesSchedule(schedule))
				.returning()
				.get();
			if (!updated) throw scheduleChanged();
			return updated;
		},
		{ behavior: "immediate" },
	);

export const saveScheduleEnabled = (schedule: BackupSchedule, enabled: boolean) => {
	const updated = db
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
};
