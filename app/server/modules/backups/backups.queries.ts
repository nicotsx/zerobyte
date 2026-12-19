import { NotFoundError } from "http-errors-enhanced";
import { and, eq } from "drizzle-orm";
import { asShortId } from "~/server/utils/branded";
import { db } from "../../db/db";
import { backupSchedulesTable } from "../../db/schema";
import { readVolume } from "../../db/volume";

type BackupStatusType = "in_progress" | "success" | "warning" | "error";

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
			with: { volume: true, repository: true, mirrors: { columns: { id: true } } },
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

	updateStatus: async (
		scheduleId: number,
		organizationId: string,
		status: {
			lastBackupStatus?: BackupStatusType;
			lastBackupAt?: number;
			lastBackupError?: string | null;
			nextBackupAt?: number | null;
			failureRetryCount?: number;
		},
	) => {
		return db
			.update(backupSchedulesTable)
			.set({ ...status, updatedAt: Date.now() })
			.where(
				and(eq(backupSchedulesTable.id, scheduleId), eq(backupSchedulesTable.organizationId, organizationId)),
			);
	},
};

export const mirrorQueries = {
	findForCompletedBackup: async (scheduleId: number, organizationId: string) => {
		return db.query.backupScheduleMirrorsTable.findMany({
			where: { scheduleId, enabled: true, backupSchedule: { organizationId } },
			with: { repository: true, backupSchedule: true },
		});
	},

	findByScheduleAndRepository: async (scheduleId: number, repositoryId: string) => {
		return db.query.backupScheduleMirrorsTable.findFirst({
			where: { scheduleId, repositoryId },
			with: { repository: true },
		});
	},
};

export const repositoryQueries = {
	findByIdOrShortId: (id: string, organizationId: string) =>
		db.query.repositoriesTable.findFirst({
			where: { AND: [{ organizationId }, { OR: [{ id }, { shortId: { eq: asShortId(id) } }] }] },
		}),

	findById: async (repositoryId: string, organizationId: string) => {
		return db.query.repositoriesTable.findFirst({
			where: { AND: [{ id: repositoryId }, { organizationId }] },
		});
	},
};
