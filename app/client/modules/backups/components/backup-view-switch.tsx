import { useSuspenseQuery } from "@tanstack/react-query";
import { LayoutGrid, Table2, type LucideIcon } from "lucide-react";
import { listBackupSchedulesOptions } from "~/client/api-client/@tanstack/react-query.gen";
import { ToggleGroup, ToggleGroupItem } from "~/client/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "~/client/components/ui/tooltip";
import { isBackupsView, useBackupsView, type BackupsView } from "../lib/use-backups-view";

const VIEW_OPTIONS: Array<{ value: BackupsView; label: string; icon: LucideIcon }> = [
	{ value: "cards", label: "Cards", icon: LayoutGrid },
	{ value: "table", label: "Table", icon: Table2 },
];

export const BackupViewSwitch = () => {
	const [view, setView] = useBackupsView();
	const { data: schedules } = useSuspenseQuery({ ...listBackupSchedulesOptions() });

	if (schedules.length === 0) return null;

	return (
		<ToggleGroup
			type="single"
			size="sm"
			spacing={0.5}
			value={view}
			onValueChange={(next) => {
				if (isBackupsView(next)) setView(next);
			}}
			aria-label="Backup jobs view"
			className="rounded-full border border-border/80 bg-card p-0.5 dark:border-border/50 dark:bg-muted/30"
		>
			{VIEW_OPTIONS.map((option) => (
				<Tooltip key={option.value}>
					<TooltipTrigger asChild>
						<ToggleGroupItem
							value={option.value}
							aria-label={option.label}
							className="size-7 min-w-7 rounded-full px-0 text-muted-foreground hover:bg-transparent hover:text-foreground aria-checked:bg-strong-accent/10 aria-checked:text-strong-accent [&_svg:not([class*='size-'])]:size-3.5"
						>
							<option.icon />
						</ToggleGroupItem>
					</TooltipTrigger>
					<TooltipContent>{option.label}</TooltipContent>
				</Tooltip>
			))}
		</ToggleGroup>
	);
};
