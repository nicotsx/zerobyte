import { logger } from "@zerobyte/core/node";
import { toMessage } from "@zerobyte/core/utils";
import { cleanupLegacyResticFiles } from "./cleanup-legacy-restic-files";
import { v00001 } from "./migrations/00001-retag-snapshots";
import { v00002 } from "./migrations/00002-isolate-restic-passwords";
import { v00003 } from "./migrations/00003-assign-organization";
import { v00004 } from "./migrations/00004-concat-path-name";
import { v00005 } from "./migrations/00005-split-backup-include-paths";
import { v00006 } from "./migrations/00006-map-smb-files-to-container-uid-gid";
import { v00007 } from "./migrations/00007-require-recovery-key-redownload";
import { v00008 } from "./migrations/00008-backfill-mirror-sync-tasks";
import { v00009 } from "./migrations/00009-separate-organization-secrets";
import { v00010 } from "./migrations/00010-encrypt-oidc-configurations";
import { v00012 } from "./migrations/00012-backfill-repository-access";
import { appMetadataTable } from "../../db/schema";
import { db } from "../../db/db";

const MIGRATION_KEY_PREFIX = "migration:";

const recordMigrationCheckpoint = async (version: string): Promise<void> => {
	const key = `${MIGRATION_KEY_PREFIX}${version}`;
	const now = Date.now();

	await db
		.insert(appMetadataTable)
		.values({
			key,
			value: JSON.stringify({ completedAt: new Date().toISOString() }),
			createdAt: now,
			updatedAt: now,
		})
		.onConflictDoUpdate({
			target: appMetadataTable.key,
			set: { value: JSON.stringify({ completedAt: new Date().toISOString() }), updatedAt: now },
		});

	logger.info(`Recorded migration checkpoint for ${version}`);
};

const hasMigrationCheckpoint = async (id: string): Promise<boolean> => {
	const key = `${MIGRATION_KEY_PREFIX}${id}`;
	const result = await db.query.appMetadataTable.findFirst({ where: { key } });
	return result !== undefined;
};

type MigrationEntity = {
	execute: () => Promise<{ success: boolean; errors: Array<{ name: string; error: string }> }>;
	id: string;
	type: "maintenance" | "critical";
	dependsOn?: string[];
};

const v00011: MigrationEntity = {
	id: "00011-cleanup-restic-workspaces",
	type: "maintenance",
	execute: async () => {
		try {
			await cleanupLegacyResticFiles();
			return { success: true, errors: [] };
		} catch (error) {
			return { success: false, errors: [{ name: "Restic workspaces", error: toMessage(error) }] };
		}
	},
};

const registry: MigrationEntity[] = [
	v00001,
	v00002,
	v00003,
	v00004,
	v00005,
	v00006,
	v00007,
	v00008,
	v00009,
	v00010,
	v00011,
	v00012,
];

export const runMigrations = async () => {
	const [user, oidcProvider, repository] = await Promise.all([
		db.query.usersTable.findFirst({ columns: { id: true } }),
		db.query.ssoProvider.findFirst({ where: { oidcConfig: { isNotNull: true } }, columns: { id: true } }),
		db.query.repositoriesTable.findFirst({ columns: { id: true } }),
	]);

	if (!user && !oidcProvider && !repository) {
		logger.debug("Fresh installation detected, skipping migration checkpoint validation.");

		for (const migration of registry) {
			const hasCheckpoint = await hasMigrationCheckpoint(migration.id);
			if (!hasCheckpoint) {
				await recordMigrationCheckpoint(migration.id);
			}
		}

		return;
	}

	for (const migration of registry) {
		const alreadyMigrated = await hasMigrationCheckpoint(migration.id);

		if (alreadyMigrated) {
			logger.debug(`Migration ${migration.id} already completed, skipping.`);
			continue;
		}

		if (migration.dependsOn) {
			for (const dep of migration.dependsOn) {
				const depCompleted = await hasMigrationCheckpoint(dep);
				if (!depCompleted) {
					const err = [
						"================================================================================",
						`🚨 MIGRATION ERROR: Migration ${migration.id} depends on migration ${dep}.`,
						"The application cannot start until the required migration has successfully completed.",
						"Please fix the issues and restart the application.",
						"",
						"Seek support by opening an issue on the Zerobyte GitHub repository if you need assistance.",
						"================================================================================",
					];
					err.forEach(logger.error);
					process.exit(1);
				}
			}
		}

		logger.info(`Running migration: ${migration.id} (${migration.type})`);
		const result = await migration.execute();
		if (result.success) {
			logger.info(`Migration ${migration.id} completed successfully.`);
			await recordMigrationCheckpoint(migration.id);
		} else {
			logger.error(`Migration ${migration.id} completed with errors: ${result.errors.length} items failed.`);
			for (const err of result.errors) {
				logger.error(`Migration failure - ${err.name}: ${err.error}`);
			}

			if (migration.type === "critical") {
				const err = [
					"================================================================================",
					`🚨 MIGRATION ERROR: Critical migration ${migration.id} failed.`,
					"",
					"The application cannot start until this migration has successfully completed.",
					"",
					"Please fix the issues and restart the application. Seek support by opening an issue",
					"on the Zerobyte GitHub repository if you need assistance.",
					"================================================================================",
				];
				err.forEach(logger.error);
				process.exit(1);
			}
		}
	}
};
