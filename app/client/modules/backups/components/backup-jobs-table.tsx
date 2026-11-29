import {
	createColumnHelper,
	flexRender,
	type ColumnFiltersState,
	type SortingState,
	useTable,
} from "@tanstack/react-table";
import { Link, useNavigate } from "@tanstack/react-router";
import { Bell, Database, Loader2, Pause, Play, Plus, RotateCcw, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { DataTableSortHeader } from "~/client/components/data-table-sort-header";
import { TimeAgo } from "~/client/components/time-ago";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "~/client/components/ui/alert-dialog";
import { Button } from "~/client/components/ui/button";
import { Card } from "~/client/components/ui/card";
import { Checkbox } from "~/client/components/ui/checkbox";
import { Input } from "~/client/components/ui/input";
import { Kbd } from "~/client/components/ui/kbd";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "~/client/components/ui/select";
import { Switch } from "~/client/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "~/client/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "~/client/components/ui/tooltip";
import { useCookieState } from "~/client/hooks/use-cookie-state";
import { useTimeFormat } from "~/client/lib/datetime";
import { dataTableFeatures } from "~/client/lib/data-table";
import { cn } from "~/client/lib/utils";
import { countJobs, describeCron, getJobHealth, needsAttention, type BackupJob } from "../lib/backup-jobs";
import type { JobActions } from "../lib/use-job-actions";
import { FloatingBar, JobDot } from "./backup-job-controls";

const STATUS_FILTERS: Record<string, (job: BackupJob) => boolean> = {
	attention: needsAttention,
	active: (job) => job.enabled,
	paused: (job) => !job.enabled,
};

const matchesSearch = (job: BackupJob, search: string) => {
	const query = search.trim().toLowerCase();
	return [job.name, job.sourceLabel, job.repositoryName].some((value) => value.toLowerCase().includes(query));
};

const getRepositoryOptions = (jobs: BackupJob[]) => {
	const names = new Map(jobs.map((job) => [job.repositoryId, job.repositoryName]));
	return [...names].sort(([, a], [, b]) => a.localeCompare(b));
};

const CountCell = ({ icon: Icon, names }: { icon: typeof Bell; names: string[] }) => {
	if (names.length === 0) return <span className="text-muted-foreground/40">—</span>;

	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<button
					type="button"
					className="inline-flex items-center gap-1.5 rounded-sm font-mono text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
				>
					<Icon className="size-3.5" />
					<span className="text-foreground">{names.length}</span>
				</button>
			</TooltipTrigger>
			<TooltipContent>{names.join(" · ")}</TooltipContent>
		</Tooltip>
	);
};

const columnHelper = createColumnHelper<typeof dataTableFeatures, BackupJob>();

type Props = {
	jobs: BackupJob[];
	actions: JobActions;
	isActive?: boolean;
};

export const BackupJobsTable = ({ jobs, actions, isActive = true }: Props) => {
	const navigate = useNavigate();
	const { formatShortDateTime, formatDateTime } = useTimeFormat();

	const [columnFilters, setColumnFilters] = useState<ColumnFiltersState>([]);
	const [sorting, setSorting] = useCookieState<SortingState>("sorting_backups", []);

	const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
	const [anchorId, setAnchorId] = useState<string | null>(null);

	const [jobsToDelete, setJobsToDelete] = useState<BackupJob[]>([]);
	const [deleteOpen, setDeleteOpen] = useState(false);

	const clearSelection = () => {
		setSelectedIds(new Set());
		setAnchorId(null);
	};

	const toggleSelection = (rowIds: string[], shortId: string, shiftKey: boolean) => {
		const index = rowIds.indexOf(shortId);
		const anchorIndex = anchorId ? rowIds.indexOf(anchorId) : -1;

		if (shiftKey && anchorIndex !== -1) {
			const range = rowIds.slice(Math.min(anchorIndex, index), Math.max(anchorIndex, index) + 1);
			setSelectedIds(new Set([...selectedIds, ...range]));
			return;
		}

		const next = new Set(selectedIds);
		if (next.has(shortId)) {
			next.delete(shortId);
		} else {
			next.add(shortId);
		}

		setSelectedIds(next);
		setAnchorId(shortId);
	};

	const columns = columnHelper.columns([
		columnHelper.display({
			id: "select",
			header: ({ table }) => {
				const rowIds = table.getRowModel().rows.map((row) => row.original.shortId);
				const allSelected = rowIds.length > 0 && rowIds.every((id) => selectedIds.has(id));

				return (
					<Checkbox
						checked={allSelected}
						disabled={rowIds.length === 0}
						onCheckedChange={() => (allSelected ? clearSelection() : setSelectedIds(new Set(rowIds)))}
						aria-label="Select all"
					/>
				);
			},
			cell: ({ row, table }) => (
				<Checkbox
					checked={selectedIds.has(row.original.shortId)}
					onClick={(event) => {
						event.stopPropagation();
						const rowIds = table.getRowModel().rows.map((tableRow) => tableRow.original.shortId);
						toggleSelection(rowIds, row.original.shortId, event.shiftKey);
					}}
					aria-label={`Select ${row.original.name}`}
				/>
			),
		}),
		columnHelper.accessor("name", {
			header: ({ column }) => (
				<DataTableSortHeader column={column} title="Job" sortDirection={column.getIsSorted()} />
			),
			sortFn: "text",
			filterFn: (row, _id, value: string) => matchesSearch(row.original, value),
			cell: ({ row }) => (
				<div className="flex items-center gap-3">
					<JobDot job={row.original} />
					<div className="min-w-0">
						<Link
							to="/backups/$backupId"
							params={{ backupId: row.original.shortId }}
							onClick={(event) => event.stopPropagation()}
							className={cn(
								"block max-w-56 truncate font-medium hover:underline",
								!row.original.enabled && "text-muted-foreground",
							)}
						>
							{row.original.name}
						</Link>
						<div className="max-w-56 truncate font-mono text-[11px] text-muted-foreground">
							{row.original.sourceLabel}
						</div>
					</div>
				</div>
			),
		}),
		columnHelper.accessor("repositoryName", {
			id: "repository",
			header: ({ column }) => (
				<DataTableSortHeader column={column} title="Repository" sortDirection={column.getIsSorted()} />
			),
			sortFn: "text",
			filterFn: (row, _id, value: string) => row.original.repositoryId === value,
			cell: ({ getValue }) => <span className="font-mono text-xs text-muted-foreground">{getValue()}</span>,
		}),
		columnHelper.display({
			id: "schedule",
			header: "Schedule",
			cell: ({ row }) => (
				<Tooltip>
					<TooltipTrigger asChild>
						<span className={cn("text-sm", !row.original.cron && "text-muted-foreground")}>
							{describeCron(row.original.cron)}
						</span>
					</TooltipTrigger>
					{row.original.cron && <TooltipContent className="font-mono">{row.original.cron}</TooltipContent>}
				</Tooltip>
			),
		}),
		columnHelper.accessor((job) => job.lastBackupAt ?? undefined, {
			id: "last",
			header: ({ column }) => (
				<DataTableSortHeader column={column} title="Last backup" sortDirection={column.getIsSorted()} />
			),
			sortUndefined: "last",
			cell: ({ row }) => {
				const health = getJobHealth(row.original);
				if (health === "running") return <span className="text-sm text-blue-500">Running…</span>;

				return (
					<Tooltip>
						<TooltipTrigger asChild>
							<span
								className={cn("text-sm", {
									"text-red-500": health === "error",
									"text-yellow-500": health === "warning",
								})}
							>
								<TimeAgo date={row.original.lastBackupAt} />
							</span>
						</TooltipTrigger>
						<TooltipContent>{formatDateTime(row.original.lastBackupAt)}</TooltipContent>
					</Tooltip>
				);
			},
		}),
		columnHelper.accessor((job) => (job.enabled ? (job.nextBackupAt ?? undefined) : undefined), {
			id: "next",
			header: ({ column }) => (
				<DataTableSortHeader column={column} title="Next backup" sortDirection={column.getIsSorted()} />
			),
			sortUndefined: "last",
			cell: ({ getValue }) => {
				const nextBackupAt = getValue();
				if (nextBackupAt === undefined) return <span className="text-muted-foreground/40">—</span>;

				return <span className="text-sm">{formatShortDateTime(nextBackupAt)}</span>;
			},
		}),
		columnHelper.accessor((job) => job.notifications.length, {
			id: "notifications",
			header: ({ column }) => (
				<DataTableSortHeader column={column} title="Notify" sortDirection={column.getIsSorted()} />
			),
			cell: ({ row }) => (
				<CountCell icon={Bell} names={row.original.notifications.map((assignment) => assignment.name)} />
			),
		}),
		columnHelper.accessor((job) => job.mirrors.length, {
			id: "mirrors",
			header: ({ column }) => (
				<DataTableSortHeader column={column} title="Mirrors" sortDirection={column.getIsSorted()} />
			),
			cell: ({ row }) => <CountCell icon={Database} names={row.original.mirrors.map((mirror) => mirror.name)} />,
		}),
		columnHelper.accessor("enabled", {
			header: "Enabled",
			enableSorting: false,
			filterFn: (row, _id, value: string) => STATUS_FILTERS[value]?.(row.original) ?? true,
			cell: ({ row }) => (
				<Switch
					className="align-middle"
					checked={row.original.enabled}
					disabled={actions.isToggling(row.original) || (!row.original.enabled && row.original.cron === "")}
					aria-label={`${row.original.enabled ? "Pause" : "Enable"} ${row.original.name}`}
					onClick={(event) => event.stopPropagation()}
					onCheckedChange={(enabled) => actions.setEnabled([row.original], enabled)}
				/>
			),
		}),
		columnHelper.display({
			id: "run",
			cell: ({ row }) => (
				<Tooltip>
					<TooltipTrigger asChild>
						<Button
							variant="ghost"
							size="icon"
							className="size-8 text-muted-foreground hover:text-foreground"
							disabled={row.original.isRunning}
							aria-label={`Run ${row.original.name} now`}
							onClick={(event) => {
								event.stopPropagation();
								void actions.runNow([row.original]);
							}}
						>
							{row.original.isRunning ? (
								<Loader2 className="size-4 animate-spin" />
							) : (
								<Play className="size-4" />
							)}
						</Button>
					</TooltipTrigger>
					<TooltipContent>Backup now</TooltipContent>
				</Tooltip>
			),
		}),
	]);

	const table = useTable({
		features: dataTableFeatures,
		data: jobs,
		columns,
		getRowId: (job) => job.shortId,
		state: { columnFilters, sorting },
		onColumnFiltersChange: setColumnFilters,
		onSortingChange: setSorting,
	});

	const rows = table.getRowModel().rows;
	const selectedJobs = rows.map((row) => row.original).filter((job) => selectedIds.has(job.shortId));
	const hasSelection = selectedJobs.length > 0;
	const hasFilters = columnFilters.length > 0;

	const search = (table.getColumn("name")?.getFilterValue() as string) ?? "";
	const status = (table.getColumn("enabled")?.getFilterValue() as string) ?? "";
	const repository = (table.getColumn("repository")?.getFilterValue() as string) ?? "";

	const clearFilters = () => table.resetColumnFilters();

	useEffect(() => {
		if (!hasSelection || !isActive) return;

		const onKeyDown = (event: KeyboardEvent) => {
			const target = event.target as HTMLElement;
			const isInOverlay = target.closest("[role=dialog], [role=menu], [role=listbox]") !== null;
			if (event.key !== "Escape" || isInOverlay) return;

			setSelectedIds(new Set());
			setAnchorId(null);
		};

		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [hasSelection, isActive]);

	return (
		<>
			<Card className="gap-0 p-0">
				<div className="flex flex-col items-stretch gap-2 bg-card-header p-4 py-4 md:justify-between lg:flex-row lg:items-center">
					<span className="flex flex-col flex-wrap items-stretch gap-2 sm:flex-row md:items-center">
						<Input
							className="w-full min-w-45 lg:w-45"
							placeholder="Search…"
							value={search}
							onChange={(event) =>
								table.getColumn("name")?.setFilterValue(event.target.value || undefined)
							}
						/>
						<Select
							value={status}
							onValueChange={(value) => table.getColumn("enabled")?.setFilterValue(value)}
						>
							<SelectTrigger className="w-full min-w-45 lg:w-45">
								<SelectValue placeholder="All status" />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="attention">Needs attention</SelectItem>
								<SelectItem value="active">Enabled</SelectItem>
								<SelectItem value="paused">Paused</SelectItem>
							</SelectContent>
						</Select>
						<Select
							value={repository}
							onValueChange={(value) => table.getColumn("repository")?.setFilterValue(value)}
						>
							<SelectTrigger className="w-full min-w-45 lg:w-52">
								<SelectValue placeholder="All repositories" />
							</SelectTrigger>
							<SelectContent>
								{getRepositoryOptions(jobs).map(([repositoryId, name]) => (
									<SelectItem key={repositoryId} value={repositoryId}>
										{name}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						{hasFilters && (
							<Button onClick={clearFilters} className="mt-2 w-full lg:mt-0 lg:ml-2 lg:w-auto">
								<RotateCcw className="mr-2 h-4 w-4" />
								Clear filters
							</Button>
						)}
					</span>
					<Button onClick={() => navigate({ to: "/backups/create" })}>
						<Plus size={16} className="mr-2" />
						Create job
					</Button>
				</div>

				<div className="overflow-x-auto">
					<Table className="border-t">
						<TableHeader className="bg-card-header">
							{table.getHeaderGroups().map((headerGroup) => (
								<TableRow key={headerGroup.id}>
									{headerGroup.headers.map((header) => (
										<TableHead
											key={header.id}
											className={cn("uppercase", {
												"w-10": header.column.id === "select" || header.column.id === "run",
											})}
										>
											{!header.isPlaceholder &&
												flexRender(header.column.columnDef.header, header.getContext())}
										</TableHead>
									))}
								</TableRow>
							))}
						</TableHeader>
						<TableBody>
							{rows.length === 0 && (
								<TableRow>
									<TableCell colSpan={columns.length} className="py-12 text-center">
										<div className="flex flex-col items-center gap-3">
											<p className="text-muted-foreground">No jobs match your filters.</p>
											<Button variant="outline" size="sm" onClick={clearFilters}>
												<RotateCcw className="mr-2 h-4 w-4" />
												Clear filters
											</Button>
										</div>
									</TableCell>
								</TableRow>
							)}
							{rows.map((row) => (
								<TableRow
									key={row.id}
									className={cn(
										"h-12 cursor-pointer hover:bg-accent/50",
										selectedIds.has(row.id) && "bg-accent/30",
									)}
									onClick={() => navigate({ to: "/backups/$backupId", params: { backupId: row.id } })}
								>
									{row.getVisibleCells().map((cell) => (
										<TableCell key={cell.id}>
											{flexRender(cell.column.columnDef.cell, cell.getContext())}
										</TableCell>
									))}
								</TableRow>
							))}
						</TableBody>
					</Table>
				</div>

				<div className="flex items-center justify-between gap-4 border-t bg-card-header px-4 py-2 font-mono text-sm text-muted-foreground">
					<span className="hidden items-center gap-2 text-xs xl:flex">
						<Kbd>Shift</Kbd> + click selects a range
					</span>
					<span className="ml-auto">
						<span className="font-bold text-strong-accent">{rows.length}</span> job
						{rows.length === 1 ? "" : "s"}
					</span>
				</div>
			</Card>

			{hasSelection && (
				<FloatingBar>
					<Button
						variant="ghost"
						size="icon"
						className="size-8 rounded-full"
						onClick={clearSelection}
						aria-label="Clear selection"
					>
						<X className="size-4" />
					</Button>
					<span className="whitespace-nowrap border-r pr-4 text-sm font-medium">
						{selectedJobs.length} selected
					</span>
					<Button
						variant="outline"
						size="sm"
						className="rounded-full"
						onClick={() => actions.runNow(selectedJobs)}
					>
						<Play className="mr-1.5 size-3.5" /> Backup now
					</Button>
					{selectedJobs.some((job) => !job.enabled && job.cron !== "") && (
						<Button
							variant="outline"
							size="sm"
							className="rounded-full"
							onClick={() => actions.setEnabled(selectedJobs, true)}
						>
							Enable
						</Button>
					)}
					{selectedJobs.some((job) => job.enabled) && (
						<Button
							variant="outline"
							size="sm"
							className="rounded-full"
							onClick={() => actions.setEnabled(selectedJobs, false)}
						>
							<Pause className="mr-1.5 size-3.5" /> Pause
						</Button>
					)}
					<Button
						variant="destructive"
						size="sm"
						className="rounded-full"
						aria-label="Delete selected jobs"
						onClick={() => {
							setJobsToDelete(selectedJobs);
							setDeleteOpen(true);
						}}
					>
						<Trash2 className="size-3.5" />
					</Button>
				</FloatingBar>
			)}

			<AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Delete {countJobs(jobsToDelete.length)}?</AlertDialogTitle>
						<AlertDialogDescription>
							This removes the selected backup jobs and their schedules. Snapshots already in the
							repositories are kept.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction
							className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
							onClick={() => {
								void actions.deleteJobs(jobsToDelete);
								clearSelection();
							}}
						>
							Delete {countJobs(jobsToDelete.length)}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</>
	);
};
