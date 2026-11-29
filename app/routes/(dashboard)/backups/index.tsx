import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { listBackupSchedulesOptions } from "~/client/api-client/@tanstack/react-query.gen";
import { backupTasksOptions } from "~/client/modules/backups/backup-tasks";
import { BackupViewSwitch } from "~/client/modules/backups/components/backup-view-switch";
import { BACKUPS_VIEWS, resolveBackupsView } from "~/client/modules/backups/lib/use-backups-view";
import { BackupsPage } from "~/client/modules/backups/routes/backups";

export const Route = createFileRoute("/(dashboard)/backups/")({
	component: RouteComponent,
	errorComponent: () => <div>Failed to load backups</div>,
	validateSearch: z.object({ view: z.enum(BACKUPS_VIEWS).optional().catch(undefined) }),
	beforeLoad: ({ search }) => ({ backupsView: resolveBackupsView(search.view) }),
	loader: async ({ context }) => {
		await Promise.all([
			context.queryClient.ensureQueryData({
				...listBackupSchedulesOptions(),
			}),
			context.queryClient.ensureQueryData(backupTasksOptions()),
		]);
	},
	staticData: {
		breadcrumb: () => [{ label: "Backup Jobs" }],
		headerActions: BackupViewSwitch,
	},
	head: () => ({
		meta: [
			{ title: "Zerobyte - Backup Jobs" },
			{
				name: "description",
				content: "Automate volume backups with scheduled jobs and retention policies.",
			},
		],
	}),
});

function RouteComponent() {
	return <BackupsPage />;
}
