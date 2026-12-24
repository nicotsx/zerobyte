import { repositoryWithAccess } from "~/server/db/repository-access";
import { NotFoundError } from "http-errors-enhanced";
import { and, eq } from "drizzle-orm";
import { asShortId } from "~/server/utils/branded";
import { db } from "../../db/db";
import { backupSchedulesTable } from "../../db/schema";
import { readVolume } from "../../db/volume";
import { calculateNextRun } from "./backup.helpers";
import { type BackupTransition, planBackupTiming } from "./backup-timing";

export const scheduleQueries = {
	assertExists: (organizationId: string, scheduleId: number, shortId: string) => {
		const schedule = db.query.backupSchedulesTable
			.findFirst({
				where: { organizationId, id: scheduleId, shortId: asShortId(shortId) },
				columns: { id: true },
			})
			.sync();

		if (!schedule) throw new NotFoundError("Backup schedule not found");
	},

	findById: async (scheduleId: number, organizationId: string) => {
		const schedule = await db.query.backupSchedulesTable.findFirst({
			where: { AND: [{ id: scheduleId }, { organizationId }] },
			with: { volume: true, repository: repositoryWithAccess, mirrors: { columns: { id: true } } },
		});
		if (!schedule) return undefined;

		return { ...schedule, volume: schedule.volume ? readVolume(schedule.volume) : null };
	},

	findExecutable: async (organizationId: string) => {
		const now = Date.now();
		const schedules = await db.query.backupSchedulesTable.findMany({
			where: {
				AND: [
					{ enabled: true },
					{ OR: [{ lastBackupStatus: { ne: "in_progress" } }, { lastBackupStatus: { isNull: true } }] },
					{ organizationId },
				],
			},
		});

		return schedules.filter((s) => !s.nextBackupAt || s.nextBackupAt <= now).map((s) => s.id);
	},

	updateStatus: async (scheduleId: number, organizationId: string, transition: BackupTransition) =>
		db.transaction(
			(tx) => {
				const current = tx.query.backupSchedulesTable
					.findFirst({
						where: { id: scheduleId, organizationId },
						columns: {
							timingRevision: true,
							cronExpression: true,
							enabled: true,
							maxRetries: true,
							retryDelay: true,
							nextBackupAt: true,
							failureRetryCount: true,
						},
					})
					.sync();
				if (!current) return null;
				const now = Date.now();
				const nextRun = current.cronExpression ? calculateNextRun(current.cronExpression, now) : null;
				const { retry, ...timing } = planBackupTiming(current, transition, now, nextRun);
				const recordTime =
					transition.status !== "in_progress" &&
					transition.status !== "deferred" &&
					(transition.status !== "cancelled" || transition.recordTime);
				tx.update(backupSchedulesTable)
					.set({
						...timing,
						lastBackupAt: recordTime ? now : undefined,
						lastBackupStatus:
							transition.status === "cancelled" || transition.status === "deferred"
								? "warning"
								: transition.status,
						lastBackupError: transition.status === "in_progress" ? null : transition.error,
						updatedAt: now,
					})
					.where(
						and(
							eq(backupSchedulesTable.id, scheduleId),
							eq(backupSchedulesTable.organizationId, organizationId),
						),
					)
					.run();
				return retry;
			},
			{ behavior: "immediate" },
		),
};

export const mirrorQueries = {
	findForCompletedBackup: async (scheduleId: number, organizationId: string) => {
		return db.query.backupScheduleMirrorsTable.findMany({
			where: { scheduleId, enabled: true, backupSchedule: { organizationId } },
			with: { repository: repositoryWithAccess, backupSchedule: true },
		});
	},

	findByScheduleAndRepository: async (scheduleId: number, repositoryId: string) => {
		return db.query.backupScheduleMirrorsTable.findFirst({
			where: { scheduleId, repositoryId },
			with: { repository: repositoryWithAccess },
		});
	},
};

export const repositoryQueries = {
	findByIdOrShortId: (id: string, organizationId: string, tx: Pick<typeof db, "query"> = db) =>
		tx.query.repositoriesTable.findFirst({
			...repositoryWithAccess,
			where: { AND: [{ organizationId }, { OR: [{ id }, { shortId: { eq: asShortId(id) } }] }] },
		}),

	findById: async (repositoryId: string, organizationId: string) => {
		return db.query.repositoriesTable.findFirst({
			...repositoryWithAccess,
			where: { AND: [{ id: repositoryId }, { organizationId }] },
		});
	},
};
