import { usePermissions } from "~/client/hooks/use-permissions";
import { useCallback, useState, type ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import { AlertTriangle, ChevronRight, Download, RotateCcw, Square } from "lucide-react";
import { Button } from "~/client/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "~/client/components/ui/tooltip";
import { Card, CardContent } from "~/client/components/ui/card";
import { SegmentedControl } from "~/client/components/ui/segmented-control";
import { Input } from "~/client/components/ui/input";
import { Label } from "~/client/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "~/client/components/ui/select";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "~/client/components/ui/alert-dialog";
import { FolderSelector } from "~/client/components/folder-selector";
import {
	RestoreDestinationPicker,
	getRestoreDestinationOptions,
	type RestoreDestinationId,
} from "~/client/components/restore-destination";
import { SnapshotTreeBrowser } from "~/client/components/file-browsers/snapshot-tree-browser";
import { RestoreProgress } from "~/client/components/restore-progress";
import { cancelTaskMutation, restoreSnapshotMutation } from "~/client/api-client/@tanstack/react-query.gen";
import { useRestoreTask } from "~/client/modules/repositories/restore-tasks";
import { OVERWRITE_MODES, type OverwriteMode } from "@zerobyte/core/restic";
import type { GetSnapshotDetailsResponse } from "~/client/api-client";
import type { Repository } from "~/client/lib/types";
import { handleRepositoryError } from "~/client/lib/errors";
import { useNavigate } from "@tanstack/react-router";
import { cn } from "~/client/lib/utils";
import { useTimeFormat } from "~/client/lib/datetime";

const overwriteOptions: Array<{ value: OverwriteMode; label: string; description: string; summary: string }> = [
	{
		value: OVERWRITE_MODES.always,
		label: "Always",
		description: "Existing files are replaced with the snapshot version.",
		summary: "Always overwritten",
	},
	{
		value: OVERWRITE_MODES.ifChanged,
		label: "If changed",
		description: "Existing files are replaced only when their content differs from the snapshot.",
		summary: "Overwritten if the content changed",
	},
	{
		value: OVERWRITE_MODES.ifNewer,
		label: "If newer",
		description: "Existing files are replaced only when the snapshot version is newer.",
		summary: "Overwritten if the snapshot is newer",
	},
	{
		value: OVERWRITE_MODES.never,
		label: "Never",
		description: "Existing files are kept. Only missing files are restored.",
		summary: "Never overwritten",
	},
];

type SourceMachine = GetSnapshotDetailsResponse["restore"]["sourceMachine"];

const getRestoreTarget = (source: SourceMachine | null, custom: boolean, path: string, rootId: string) => {
	if (!source) {
		if (custom && !path) return null;
		return { targetPath: custom ? path : undefined };
	}
	if (source.status === "unavailable") return null;
	if (!custom) return { targetAgentId: source.id };
	if (!source.roots.some((root) => root.id === rootId)) return null;
	return { targetAgentId: source.id, targetFolder: { rootId, relativePath: path } };
};

interface RestoreFormProps {
	repository: Repository;
	snapshot: GetSnapshotDetailsResponse;
	returnPath: string;
}

export function RestoreForm({ repository, snapshot, returnPath }: RestoreFormProps) {
	const snapshotId = snapshot.short_id;
	const navigate = useNavigate();
	const { formatDateTime } = useTimeFormat();

	const { sourceMachine, queryBasePath, displayBasePath } = snapshot.restore;
	const source = sourceMachine.status === "available" ? sourceMachine : null;
	const hosted = repository.agentId && repository.agentId !== "local";
	const localFilesystem = usePermissions().hasRuntimeFeature("localFilesystem");
	const destinationOptions = getRestoreDestinationOptions(snapshot.restore).filter((option) => {
		if (option.id === "serverFolder") return localFilesystem && !hosted;
		if (option.id === "original") return localFilesystem || Boolean(sourceMachine.name) || option.needsSourceSetup;

		return true;
	});
	const availableDestinations = destinationOptions.filter((option) => option.unavailableReason === null);

	const [requestedDestination, setRequestedDestination] = useState<RestoreDestinationId | null>(null);
	const [serverTargetPath, setServerTargetPath] = useState("");
	const [sourceSubfolder, setSourceSubfolder] = useState("");
	const [targetRootId, setTargetRootId] = useState(source?.roots[0]?.id ?? "");
	const [overwriteMode, setOverwriteMode] = useState<OverwriteMode>("always");
	const [showAdvanced, setShowAdvanced] = useState(false);
	const [excludeXattr, setExcludeXattr] = useState("");

	const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
	const [selectedPathKind, setSelectedPathKind] = useState<"file" | "dir" | null>(null);

	const requestedOption = availableDestinations.find((option) => option.id === requestedDestination);
	const destination = (requestedOption ?? availableDestinations[0])?.id ?? null;
	const selectedPathCount = selectedPaths.size;
	const trimmedServerTargetPath = serverTargetPath.trim();
	const machine = destination === "serverFolder" ? null : source;
	const target =
		destination &&
		getRestoreTarget(
			machine,
			destination !== "original",
			destination === "serverFolder" ? trimmedServerTargetPath : sourceSubfolder.trim(),
			targetRootId,
		);

	const {
		data: restoreStart,
		mutate: restoreSnapshot,
		isPending: isRestoring,
		reset: resetRestoreMutation,
	} = useMutation({
		...restoreSnapshotMutation(),
		onError: (error) => {
			handleRepositoryError("Restore failed", error, repository.shortId);
		},
	});

	const {
		restoreProgress,
		finishedRestoreTask,
		clearFinishedRestoreTask,
		activeRestoreTaskId,
		isRestoreRunning: isRestoreTaskRunning,
	} = useRestoreTask(repository.shortId, snapshotId, restoreStart?.restoreId);

	const cancelRestore = useMutation({
		...cancelTaskMutation(),
		onError: (error) => {
			handleRepositoryError("Failed to cancel restore", error, repository.shortId);
		},
	});

	const handleRestore = () => {
		if (!target) return;

		const excludeXattrValues = excludeXattr
			.split(",")
			.map((value) => value.trim())
			.filter(Boolean);

		const includePaths = Array.from(selectedPaths);

		clearFinishedRestoreTask();
		resetRestoreMutation();

		restoreSnapshot({
			path: { shortId: repository.shortId },
			body: {
				snapshotId,
				include: includePaths.length > 0 ? includePaths : undefined,
				selectedItemKind: includePaths.length === 1 ? (selectedPathKind ?? undefined) : undefined,
				excludeXattr: excludeXattrValues.length > 0 ? excludeXattrValues : undefined,
				...target,
				overwrite: overwriteMode,
			},
		});
	};

	const handleDownload = useCallback(() => {
		if (selectedPaths.size > 1) return;

		const url = new URL(
			`/api/v1/repositories/${repository.shortId}/snapshots/${snapshotId}/dump`,
			window.location.origin,
		);

		const [selectedPath] = selectedPaths;
		if (selectedPath) {
			url.searchParams.set("path", selectedPath);
			if (selectedPathKind) {
				url.searchParams.set("kind", selectedPathKind);
			}
		}

		window.location.assign(url.toString());
	}, [repository.shortId, snapshotId, selectedPathKind, selectedPaths]);

	const acknowledgeRestoreResult = useCallback(() => {
		clearFinishedRestoreTask();
		resetRestoreMutation();
	}, [clearFinishedRestoreTask, resetRestoreMutation]);

	const clearSelection = () => {
		setSelectedPaths(new Set());
		setSelectedPathKind(null);
	};

	const canDownload = !hosted && selectedPathCount <= 1;
	const isRestoreRunning = isRestoring || isRestoreTaskRunning;
	const restoreSucceeded = finishedRestoreTask?.status === "succeeded";
	const restoreCancelled = finishedRestoreTask?.status === "cancelled";

	function getDownloadButtonText(): string {
		if (selectedPathCount > 0) {
			return `Download ${selectedPathCount} ${selectedPathCount === 1 ? "item" : "items"}`;
		}
		return "Download All";
	}

	function getRestoreButtonText(): string {
		if (isRestoreRunning) {
			return "Restoring...";
		}
		if (selectedPathCount > 0) {
			return `Restore ${selectedPathCount} ${selectedPathCount === 1 ? "item" : "items"}`;
		}
		return "Restore All";
	}

	const filesSummary =
		selectedPathCount === 0
			? "Whole snapshot"
			: `${selectedPathCount} selected ${selectedPathCount === 1 ? "item" : "items"}`;

	const overwriteOption = overwriteOptions.find((option) => option.value === overwriteMode);

	const selectedRoot = source?.roots.find((root) => root.id === targetRootId);
	const trimmedSourceSubfolder = sourceSubfolder.trim().replace(/^\/+|\/+$/g, "");
	const destinationMachine = machine?.name ?? "this server";

	let destinationSummary: string | null = "Original location";
	if (destination === "serverFolder") {
		destinationSummary = trimmedServerTargetPath || null;
	} else if (destination === "sourceFolder") {
		const folderParts = [selectedRoot?.label, trimmedSourceSubfolder].filter(Boolean);
		destinationSummary = selectedRoot ? folderParts.join("/") : null;
	}

	return (
		<div className="@container space-y-6">
			<div className="flex flex-wrap items-start justify-between gap-4">
				<div className="space-y-1">
					<h1 className="text-2xl font-bold">Restore Snapshot</h1>
					<p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
						<span className="rounded-sm bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">
							{snapshotId}
						</span>
						<span>{repository.name}</span>
						<span aria-hidden="true">·</span>
						<span>{snapshot.hostname || "Unknown host"}</span>
						<span aria-hidden="true">·</span>
						<span>{formatDateTime(snapshot.time)}</span>
					</p>
				</div>
				<Button variant="outline" onClick={() => navigate({ to: returnPath })}>
					Cancel
				</Button>
			</div>

			<div className="grid grid-cols-1 gap-6 @wide:grid-cols-2">
				<RestoreStep
					number={1}
					title="Files"
					description="Tick what you need, or leave everything unticked to restore the whole snapshot."
					className="min-w-0"
					contentClassName="flex min-h-0 flex-1 flex-col"
					action={
						<>
							<span
								className={cn(
									"rounded-sm border border-border px-2 py-1 text-xs text-muted-foreground",
									{ "border-foreground/30 text-foreground": selectedPathCount > 0 },
								)}
							>
								{selectedPathCount === 0 && "Whole snapshot"}
								{selectedPathCount > 0 &&
									`${selectedPathCount} ${selectedPathCount === 1 ? "item" : "items"} selected`}
							</span>
							<Button
								variant="ghost"
								size="sm"
								className={cn({ hidden: selectedPathCount === 0 })}
								onClick={clearSelection}
							>
								Clear
							</Button>
						</>
					}
				>
					<SnapshotTreeBrowser
						repositoryId={repository.shortId}
						snapshotId={snapshotId}
						queryBasePath={queryBasePath}
						displayBasePath={displayBasePath ?? undefined}
						pageSize={500}
						className="flex min-h-0 flex-1 flex-col"
						treeContainerClassName="max-h-[34rem] min-h-40 flex-1 overflow-auto rounded-sm border border-border"
						treeClassName="px-2 py-2"
						loadingMessage="Loading files..."
						emptyMessage="No files in this snapshot"
						withCheckboxes
						selectedPaths={selectedPaths}
						onSelectionChange={setSelectedPaths}
						onSingleSelectionKindChange={setSelectedPathKind}
						stateClassName="flex-1 rounded-sm border border-border"
					/>
				</RestoreStep>

				<div className="min-w-0 space-y-6">
					<RestoreStep
						number={2}
						title="Destination"
						description="Choose where the restored files are written."
					>
						{destinationOptions.length === 0 && (
							<output>
								No source machine is available for this snapshot. Restores to the server are disabled.
							</output>
						)}
						<RestoreDestinationPicker
							options={destinationOptions}
							value={destination}
							onChange={setRequestedDestination}
							details={{
								sourceFolder: (
									<div className="grid gap-4 @medium:grid-cols-2">
										<div className="space-y-2">
											<Label htmlFor="restore-root">Folder</Label>
											<Select value={targetRootId} onValueChange={setTargetRootId}>
												<SelectTrigger id="restore-root" className="w-full">
													<SelectValue placeholder="Choose a folder" />
												</SelectTrigger>
												<SelectContent>
													{source?.roots.map((root) => (
														<SelectItem key={root.id} value={root.id}>
															{root.label}
														</SelectItem>
													))}
												</SelectContent>
											</Select>
										</div>
										<div className="space-y-2">
											<Label htmlFor="restore-relative-path">Subfolder (optional)</Label>
											<Input
												id="restore-relative-path"
												placeholder="restored/photos"
												value={sourceSubfolder}
												onChange={(event) => setSourceSubfolder(event.target.value)}
											/>
										</div>
									</div>
								),
								serverFolder: (
									<FolderSelector value={serverTargetPath} onChange={setServerTargetPath} />
								),
							}}
						/>
					</RestoreStep>

					<RestoreStep
						number={3}
						title="Overwrite existing files"
						description="Applies when a file already exists at the destination."
					>
						<SegmentedControl
							aria-label="Overwrite existing files"
							value={overwriteMode}
							onValueChange={setOverwriteMode}
							options={overwriteOptions}
							className="grid-flow-row grid-cols-2 @narrow:grid-flow-col @narrow:grid-cols-none"
						/>
						<p className="mt-3 text-sm text-muted-foreground">{overwriteOption?.description}</p>

						<div className="mt-4 border-t border-border pt-4">
							<button
								type="button"
								className="flex cursor-pointer items-center gap-2 text-sm text-muted-foreground transition-colors hover:text-foreground"
								aria-expanded={showAdvanced}
								onClick={() => setShowAdvanced(!showAdvanced)}
							>
								<ChevronRight
									className={cn("size-4 transition-transform", { "rotate-90": showAdvanced })}
								/>
								Advanced options
							</button>
							{showAdvanced && (
								<div className="mt-4 space-y-2">
									<Label htmlFor="exclude-xattr">Exclude extended attributes</Label>
									<Input
										id="exclude-xattr"
										placeholder="com.apple.metadata,user.*,nfs4.*"
										value={excludeXattr}
										onChange={(e) => setExcludeXattr(e.target.value)}
									/>
									<p className="text-xs text-muted-foreground">
										Comma-separated attributes to skip during the restore.
									</p>
								</div>
							)}
						</div>
					</RestoreStep>
				</div>
			</div>

			<div className="pointer-events-none sticky bottom-0 z-20 -mt-6 space-y-3 bg-linear-to-t from-background from-45% to-transparent pt-6 pb-4 *:pointer-events-auto">
				{isRestoreRunning && <RestoreProgress progress={restoreProgress} />}

				<Card className="gap-4 px-5 py-4 shadow-xl @medium:flex-row @medium:items-center @medium:gap-8">
					<dl className="grid min-w-0 flex-1 gap-x-6 gap-y-3 @wide:grid-cols-[auto_minmax(0,auto)_auto] @wide:justify-start">
						<SummaryItem label="Files" className="hidden @wide:block">
							{filesSummary}
						</SummaryItem>
						<SummaryItem label="Destination" className="@wide:border-l @wide:border-border @wide:pl-6">
							{destinationSummary === null && (
								<span className="flex items-center gap-2 whitespace-nowrap text-alert-warning">
									<AlertTriangle className="size-3.5 shrink-0" />
									No folder chosen
								</span>
							)}
							{destinationSummary !== null && (
								<span className="block truncate" title={destinationSummary}>
									{destinationSummary}
									<span className="font-normal text-muted-foreground"> on {destinationMachine}</span>
								</span>
							)}
						</SummaryItem>
						<SummaryItem
							label="Existing files"
							className="hidden @wide:block @wide:border-l @wide:border-border @wide:pl-6"
						>
							{overwriteOption?.summary}
						</SummaryItem>
					</dl>

					<div className="flex shrink-0 gap-2">
						<Tooltip>
							<TooltipTrigger asChild>
								<span className="flex flex-1 @medium:flex-none">
									<Button
										variant="outline"
										className="w-full"
										onClick={handleDownload}
										disabled={!canDownload}
									>
										<Download className="h-4 w-4 mr-2" />
										{getDownloadButtonText()}
									</Button>
								</span>
							</TooltipTrigger>
							<TooltipContent className={cn({ hidden: canDownload })}>
								<p>
									{hosted
										? "Downloads are unavailable for repositories stored on another machine."
										: "Download is available only for one selected item, or with no selection to download everything."}
								</p>
							</TooltipContent>
						</Tooltip>
						<Button
							variant="destructive"
							className={cn("flex-1 @medium:flex-none", { hidden: !activeRestoreTaskId })}
							loading={cancelRestore.isPending}
							onClick={() =>
								activeRestoreTaskId &&
								cancelRestore.mutate({
									path: { taskId: activeRestoreTaskId },
								})
							}
						>
							<Square className="h-4 w-4 mr-2" />
							Cancel restore
						</Button>
						<Button
							variant="primary"
							className={cn("flex-1 @medium:flex-none", { hidden: !!activeRestoreTaskId })}
							onClick={handleRestore}
							disabled={isRestoreRunning || !target}
						>
							<RotateCcw className="h-4 w-4 mr-2" />
							{getRestoreButtonText()}
						</Button>
					</div>
				</Card>
			</div>

			<AlertDialog open={finishedRestoreTask !== null}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>
							<span className={cn({ hidden: !restoreSucceeded })}>Restore completed</span>
							<span className={cn({ hidden: !restoreCancelled })}>Restore cancelled</span>
							<span className={cn({ hidden: restoreSucceeded || restoreCancelled })}>Restore failed</span>
						</AlertDialogTitle>
						<AlertDialogDescription>
							<span className={cn({ hidden: !restoreSucceeded })}>
								Snapshot {snapshotId} was restored successfully.
							</span>
							<span className={cn({ hidden: !restoreCancelled })}>
								{finishedRestoreTask?.error || `Restore of snapshot ${snapshotId} was cancelled.`}
							</span>
							<span className={cn({ hidden: restoreSucceeded || restoreCancelled })}>
								{finishedRestoreTask?.error || `Snapshot ${snapshotId} could not be restored.`}
							</span>
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogAction onClick={acknowledgeRestoreResult}>OK</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</div>
	);
}

function RestoreStep({
	number,
	title,
	description,
	action,
	className,
	contentClassName,
	children,
}: {
	number: number;
	title: string;
	description: string;
	action?: ReactNode;
	className?: string;
	contentClassName?: string;
	children: ReactNode;
}) {
	return (
		<Card className={cn("gap-4", className)}>
			<div className="space-y-1 px-6">
				<div className="flex min-h-8 items-center gap-3">
					<span
						aria-hidden="true"
						className="flex size-6 shrink-0 items-center justify-center rounded-sm border border-border bg-muted/40 text-xs font-semibold text-muted-foreground"
					>
						{number}
					</span>
					<h2 className="min-w-0 flex-1 text-base font-semibold">{title}</h2>
					<div className="flex shrink-0 items-center gap-2">{action}</div>
				</div>
				<p className="text-sm text-muted-foreground">{description}</p>
			</div>
			<CardContent className={contentClassName}>{children}</CardContent>
		</Card>
	);
}

function SummaryItem({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
	return (
		<div className={cn("min-w-0 space-y-0.5", className)}>
			<dt className="text-[11px] uppercase tracking-wide text-muted-foreground">{label}</dt>
			<dd className="text-sm font-medium">{children}</dd>
		</div>
	);
}
