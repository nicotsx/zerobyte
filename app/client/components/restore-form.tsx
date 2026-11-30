import { useCallback, useId, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, ChevronDown, Circle, Download, RotateCcw, Square } from "lucide-react";
import { Button } from "~/client/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "~/client/components/ui/tooltip";
import { Alert, AlertDescription, AlertTitle } from "~/client/components/ui/alert";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/client/components/ui/card";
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
import { SnapshotTreeBrowser } from "~/client/components/file-browsers/snapshot-tree-browser";
import { RestoreProgress } from "~/client/components/restore-progress";
import { cancelTaskMutation, restoreSnapshotMutation } from "~/client/api-client/@tanstack/react-query.gen";
import { useRestoreTask } from "~/client/modules/repositories/restore-tasks";
import { OVERWRITE_MODES, type OverwriteMode } from "@zerobyte/core/restic";
import type { GetSnapshotDetailsResponse } from "~/client/api-client";
import type { Repository, Snapshot } from "~/client/lib/types";
import { handleRepositoryError } from "~/client/lib/errors";
import { useNavigate } from "@tanstack/react-router";
import { cn } from "~/client/lib/utils";
import { useTimeFormat } from "~/client/lib/datetime";

type RestoreLocation = "original" | "custom";

interface RestoreFormProps {
	repository: Repository;
	snapshot: Snapshot;
	returnPath: string;
	queryBasePath?: string;
	displayBasePath?: string;
	originalLocationUnavailableReason: string | null;
	sourceMachine?: GetSnapshotDetailsResponse["restore"]["sourceMachine"];
	sourceMachineUnavailable?: GetSnapshotDetailsResponse["restore"]["sourceMachineUnavailable"];
}

export function RestoreForm({
	repository,
	snapshot,
	returnPath,
	queryBasePath,
	displayBasePath,
	originalLocationUnavailableReason,
	sourceMachine,
	sourceMachineUnavailable,
}: RestoreFormProps) {
	const snapshotId = snapshot.short_id;
	const navigate = useNavigate();
	const { formatDateTime } = useTimeFormat();

	const snapshotBasePath = queryBasePath ?? "/";
	const machineGroupName = useId();
	const [restoreOnSource, setRestoreOnSource] = useState(false);
	const machine = restoreOnSource && !sourceMachineUnavailable ? sourceMachine : null;
	const sourceRestoreBlocked = restoreOnSource && !machine;
	const machineName = machine?.name ?? "this server";
	const originalLocationReason = machine
		? machine.originalLocationUnavailableReason
		: originalLocationUnavailableReason;
	const restoreRequiresCustomTarget = originalLocationReason !== null;
	const warningTitle = sourceRestoreBlocked
		? "Source machine restore unavailable"
		: `Choose a destination on ${machineName}`;
	const warningReason = sourceRestoreBlocked
		? (sourceMachineUnavailable?.reason ?? "This snapshot has no remote source machine.")
		: originalLocationReason;

	const [requestedRestoreLocation, setRestoreLocation] = useState<RestoreLocation>(
		restoreRequiresCustomTarget ? "custom" : "original",
	);
	const [customTargetPath, setCustomTargetPath] = useState("");
	const [targetRootId, setTargetRootId] = useState(sourceMachine?.roots[0]?.id ?? "");
	const [overwriteMode, setOverwriteMode] = useState<OverwriteMode>("always");
	const [showAdvanced, setShowAdvanced] = useState(false);
	const [excludeXattr, setExcludeXattr] = useState("");

	const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
	const [selectedPathKind, setSelectedPathKind] = useState<"file" | "dir" | null>(null);

	const trimmedCustomTargetPath = customTargetPath.trim();
	const hasCustomTarget = machine ? !!targetRootId : trimmedCustomTargetPath !== "";
	const selectedPathCount = selectedPaths.size;
	const restoreLocation = restoreRequiresCustomTarget ? "custom" : requestedRestoreLocation;
	const canRestore = !sourceRestoreBlocked && (restoreLocation === "original" || hasCustomTarget);

	const selectRestoreMachine = (onSource: boolean) => {
		setRestoreOnSource(onSource);
		setCustomTargetPath("");
		const reason = onSource ? sourceMachine?.originalLocationUnavailableReason : originalLocationUnavailableReason;
		setRestoreLocation(reason === null ? "original" : "custom");
	};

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

	const handleRestore = useCallback(() => {
		if (!canRestore) return;

		const excludeXattrValues = excludeXattr
			.split(",")
			.map((value) => value.trim())
			.filter(Boolean);

		let targetPath: string | undefined;
		let targetFolder: { rootId: string; relativePath: string } | undefined;
		if (restoreLocation === "custom") {
			if (machine) {
				targetFolder = { rootId: targetRootId, relativePath: trimmedCustomTargetPath };
			} else {
				targetPath = trimmedCustomTargetPath;
			}
		}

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
				targetPath,
				targetAgentId: machine?.id,
				targetFolder,
				overwrite: overwriteMode,
			},
		});
	}, [
		repository.shortId,
		snapshotId,
		excludeXattr,
		canRestore,
		restoreLocation,
		trimmedCustomTargetPath,
		machine,
		targetRootId,
		selectedPaths,
		selectedPathKind,
		overwriteMode,
		clearFinishedRestoreTask,
		resetRestoreMutation,
		restoreSnapshot,
	]);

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

	const canDownload = selectedPathCount <= 1;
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

	return (
		<div className="space-y-6">
			<div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
				<div>
					<h1 className="text-2xl font-bold">Restore Snapshot</h1>
					<p className="text-sm text-muted-foreground">
						{repository.name} / {snapshotId}
						{` / ${snapshot.hostname || "Unknown"} / ${formatDateTime(snapshot.time)}`}
					</p>
				</div>
				<div className="flex flex-wrap gap-2">
					<Button variant="outline" onClick={() => navigate({ to: returnPath })}>
						Cancel
					</Button>
					<Tooltip>
						<TooltipTrigger asChild>
							<span className="inline-flex">
								<Button variant="outline" onClick={handleDownload} disabled={!canDownload}>
									<Download className="h-4 w-4 mr-2" />
									{getDownloadButtonText()}
								</Button>
							</span>
						</TooltipTrigger>
						<TooltipContent className={cn({ hidden: canDownload })}>
							<p>
								Download is available only for one selected item, or with no selection to download
								everything.
							</p>
						</TooltipContent>
					</Tooltip>
					<Button
						variant="destructive"
						className={cn({ hidden: !activeRestoreTaskId })}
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
						className={cn({ hidden: !!activeRestoreTaskId })}
						onClick={handleRestore}
						disabled={isRestoreRunning || !canRestore}
					>
						<RotateCcw className="h-4 w-4 mr-2" />
						{getRestoreButtonText()}
					</Button>
				</div>
			</div>

			<div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
				<div className="space-y-6">
					{isRestoreRunning && <RestoreProgress progress={restoreProgress} />}

					{(sourceRestoreBlocked || restoreRequiresCustomTarget) && (
						<Alert variant="warning">
							<AlertTriangle className="size-4" />
							<AlertTitle>{warningTitle}</AlertTitle>
							<AlertDescription>
								<p>{warningReason}</p>
								{sourceRestoreBlocked && sourceMachineUnavailable?.needsSetup && (
									<>
										<p>
											On a Linux agent, run <code>sudo zerobyte-agent folders allow-restore</code>{" "}
											and choose the folders Zerobyte may restore into.
										</p>
										<p>
											For Docker Compose, set <code>"allowRestore": true</code> on a root in{" "}
											<code>ZEROBYTE_AGENT_ROOTS</code>, make its mount writable, and recreate the
											agent container.
										</p>
										<a
											className="underline underline-offset-4"
											href="https://zerobyte.app/docs/guides/remote-agents#restore-on-the-source-machine"
											target="_blank"
											rel="noreferrer"
										>
											Restore setup guide
										</a>
										<p>
											Update the agent if it lacks this command. Reload this page after it
											reconnects.
										</p>
									</>
								)}
							</AlertDescription>
						</Alert>
					)}

					<Card>
						<CardHeader>
							<CardTitle>Restore Location</CardTitle>
						</CardHeader>
						<CardContent className="space-y-4">
							<fieldset className="min-w-0 space-y-2">
								<legend className="mb-2 text-sm font-medium">Machine</legend>
								<label className="flex items-center gap-2 text-sm">
									<input
										type="radio"
										className="size-4 accent-primary"
										name={machineGroupName}
										checked={!restoreOnSource}
										onChange={() => selectRestoreMachine(false)}
									/>
									This server
								</label>
								<label className="flex items-center gap-2 text-sm">
									<input
										type="radio"
										className="size-4 accent-primary"
										name={machineGroupName}
										checked={restoreOnSource}
										onChange={() => selectRestoreMachine(true)}
									/>
									Source machine{sourceMachine ? ` (${sourceMachine.name})` : ""}
								</label>
							</fieldset>
							{!sourceRestoreBlocked && (
								<fieldset className="min-w-0 grid grid-cols-1 gap-2" aria-label="Restore destination">
									<Button
										type="button"
										variant={restoreLocation === "original" ? "secondary" : "outline"}
										size="sm"
										className={cn(
											"justify-start",
											restoreLocation === "original" && "border-primary bg-primary/5",
										)}
										aria-pressed={restoreLocation === "original"}
										onClick={() => setRestoreLocation("original")}
										disabled={!!restoreRequiresCustomTarget}
									>
										<span className="flex items-center gap-2">
											<CheckCircle2
												size={16}
												className={cn({ hidden: restoreLocation !== "original" })}
											/>
											<Circle
												size={16}
												className={cn({ hidden: restoreLocation === "original" })}
											/>
											Original path on {machineName}
										</span>
									</Button>
									<Button
										type="button"
										variant={restoreLocation === "custom" ? "secondary" : "outline"}
										size="sm"
										className={cn(
											"justify-start",
											restoreLocation === "custom" && "border-primary bg-primary/5",
										)}
										aria-pressed={restoreLocation === "custom"}
										onClick={() => setRestoreLocation("custom")}
									>
										<span className="flex items-center gap-2">
											<CheckCircle2
												size={16}
												className={cn({ hidden: restoreLocation !== "custom" })}
											/>
											<Circle
												size={16}
												className={cn({ hidden: restoreLocation === "custom" })}
											/>
											Custom location
										</span>
									</Button>
								</fieldset>
							)}
							{!sourceRestoreBlocked && restoreLocation === "custom" && (
								<div className="space-y-2">
									{machine ? (
										<>
											<Label htmlFor="restore-root">Restore location</Label>
											<Select value={targetRootId} onValueChange={setTargetRootId}>
												<SelectTrigger id="restore-root">
													<SelectValue placeholder="Choose a location" />
												</SelectTrigger>
												<SelectContent>
													{machine.roots.map((root) => (
														<SelectItem key={root.id} value={root.id}>
															{root.label}
														</SelectItem>
													))}
												</SelectContent>
											</Select>
											<Label htmlFor="restore-relative-path">Subfolder (optional)</Label>
											<Input
												id="restore-relative-path"
												value={customTargetPath}
												onChange={(event) => setCustomTargetPath(event.target.value)}
											/>
										</>
									) : (
										<FolderSelector value={customTargetPath} onChange={setCustomTargetPath} />
									)}
									<p className="text-xs text-muted-foreground">
										Files will be restored directly to this path
									</p>
								</div>
							)}
							{!sourceRestoreBlocked && restoreLocation === "original" && (
								<p className="text-xs text-muted-foreground break-words">
									Restore to the original paths on {machineName}.
								</p>
							)}
						</CardContent>
					</Card>

					<Card>
						<CardHeader>
							<CardTitle>Overwrite Mode</CardTitle>
							<CardDescription>How to handle existing files</CardDescription>
						</CardHeader>
						<CardContent className="space-y-3">
							<Select
								value={overwriteMode}
								onValueChange={(value) => setOverwriteMode(value as OverwriteMode)}
							>
								<SelectTrigger className="w-full">
									<SelectValue placeholder="Select overwrite behavior" />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value={OVERWRITE_MODES.always}>Always overwrite</SelectItem>
									<SelectItem value={OVERWRITE_MODES.ifChanged}>Only if content changed</SelectItem>
									<SelectItem value={OVERWRITE_MODES.ifNewer}>Only if snapshot is newer</SelectItem>
									<SelectItem value={OVERWRITE_MODES.never}>Never overwrite</SelectItem>
								</SelectContent>
							</Select>
							<p className="text-xs text-muted-foreground">
								{overwriteMode === OVERWRITE_MODES.always &&
									"Existing files will always be replaced with the snapshot version."}
								{overwriteMode === OVERWRITE_MODES.ifChanged &&
									"Files are only replaced if their content differs from the snapshot."}
								{overwriteMode === OVERWRITE_MODES.ifNewer &&
									"Files are only replaced if the snapshot version has a newer modification time."}
								{overwriteMode === OVERWRITE_MODES.never &&
									"Existing files will never be replaced, only missing files are restored."}
							</p>
						</CardContent>
					</Card>

					<Card>
						<CardHeader className="cursor-pointer" onClick={() => setShowAdvanced(!showAdvanced)}>
							<div className="flex items-center justify-between">
								<CardTitle className="text-base">Advanced options</CardTitle>
								<ChevronDown
									size={16}
									className={`transition-transform ${showAdvanced ? "rotate-180" : ""}`}
								/>
							</div>
						</CardHeader>
						{showAdvanced && (
							<CardContent className="space-y-4">
								<div className="space-y-2">
									<Label htmlFor="exclude-xattr" className="text-sm">
										Exclude extended attributes
									</Label>
									<Input
										id="exclude-xattr"
										placeholder="com.apple.metadata,user.*,nfs4.*"
										value={excludeXattr}
										onChange={(e) => setExcludeXattr(e.target.value)}
									/>
									<p className="text-xs text-muted-foreground">
										Exclude specific extended attributes during restore (comma-separated)
									</p>
								</div>
							</CardContent>
						)}
					</Card>
				</div>
				<Card className="lg:col-span-2 flex flex-col pb-0">
					<CardHeader>
						<CardTitle>Select Files to Restore</CardTitle>
						<CardDescription>
							<span className={cn({ hidden: selectedPaths.size === 0 })}>
								{selectedPaths.size} {selectedPaths.size === 1 ? "item" : "items"} selected
							</span>
							<span className={cn({ hidden: selectedPaths.size > 0 })}>
								Select specific files or folders, or leave empty to restore everything
							</span>
						</CardDescription>
					</CardHeader>
					<CardContent className="flex-1 overflow-hidden flex flex-col p-0">
						<SnapshotTreeBrowser
							repositoryId={repository.shortId}
							snapshotId={snapshotId}
							queryBasePath={snapshotBasePath}
							displayBasePath={displayBasePath}
							pageSize={500}
							className="flex flex-1 min-h-0 flex-col"
							treeContainerClassName="overflow-auto flex-1 min-h-0 border border-border rounded-md bg-card m-4"
							treeClassName="px-2 py-2"
							loadingMessage="Loading files..."
							emptyMessage="No files in this snapshot"
							withCheckboxes
							selectedPaths={selectedPaths}
							onSelectionChange={setSelectedPaths}
							onSingleSelectionKindChange={setSelectedPathKind}
							stateClassName="flex-1 min-h-0"
						/>
					</CardContent>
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
