import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { restoreTasksOptions } from "~/client/modules/repositories/restore-tasks";
import { HttpResponse, http, server } from "~/test/msw/server";
import { cleanup, createTestQueryClient, render, screen, userEvent, waitFor, within } from "~/test/test-utils";
import { taskChangedEventName } from "~/schemas/task-events";
import type { TaskOfKind } from "~/client/hooks/use-active-tasks";
import type { GetSnapshotDetailsResponse } from "~/client/api-client";
import type { Repository } from "~/client/lib/types";
import { fromAny } from "@total-typescript/shoehorn";
import { RestoreSnapshotPage } from "~/client/modules/repositories/routes/restore-snapshot";

const permissions = vi.hoisted(() => ({ localFilesystem: true }));

vi.mock("~/client/hooks/use-permissions", () => ({
	usePermissions: () => ({ can: () => true, hasRuntimeFeature: () => permissions.localFilesystem }),
}));

vi.mock("@tanstack/react-router", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tanstack/react-router")>();

	return {
		...actual,
		useNavigate: (() => vi.fn(async () => {})) as typeof actual.useNavigate,
	};
});

import { RestoreForm } from "../restore-form";

const snapshotFixture = (
	short_id: string,
	restore: Partial<GetSnapshotDetailsResponse["restore"]> = {},
): GetSnapshotDetailsResponse => ({
	restore: {
		queryBasePath: "/",
		displayBasePath: null,
		serverOriginalLocationUnavailableReason: null,
		sourceMachine: { status: "unavailable", name: null, reason: "No remote source.", needsSetup: false },
		...restore,
	},
	short_id,
	hostname: "backup-host",
	time: Date.UTC(2026, 8, 9, 13, 30),
	paths: ["/mnt/project"],
	size: 0,
	duration: 0,
	tags: [],
	retentionCategories: [],
});

class MockEventSource {
	static instances: MockEventSource[] = [];

	onerror: ((event: Event) => void) | null = null;
	private listeners = new Map<string, Set<(event: Event) => void>>();

	constructor(public url: string) {
		MockEventSource.instances.push(this);
	}

	addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
		const listeners = this.listeners.get(type) ?? new Set<(event: Event) => void>();
		const callback = typeof listener === "function" ? listener : (event: Event) => listener.handleEvent(event);
		listeners.add(callback);
		this.listeners.set(type, listeners);
	}

	emit(type: string, data: unknown) {
		const event = new MessageEvent(type, {
			data: JSON.stringify(data),
		});

		for (const listener of this.listeners.get(type) ?? []) {
			listener(event);
		}
	}

	close = vi.fn(() => this.listeners.clear());

	static reset() {
		MockEventSource.instances = [];
	}
}

const originalEventSource = globalThis.EventSource;
const repositoryId = "repo-1";
const snapshotId = "snap-1";
type TaskResponse = TaskOfKind<"restore">;
type RestoreProgress = NonNullable<TaskResponse["progress"]>["progress"];
type RestoreResult = NonNullable<TaskResponse["result"]>;

const createRestoreTask = (
	options: {
		id?: string;
		snapshotId?: string;
		status?: TaskResponse["status"];
		progress?: RestoreProgress | null;
		result?: RestoreResult | null;
		error?: string | null;
		updatedAt?: number;
	} = {},
): TaskResponse => {
	const status = options.status ?? "running";
	const updatedAt = options.updatedAt ?? 1711411200000;
	const isTerminal = status === "cancelled" || status === "succeeded" || status === "failed" || status === "stale";

	return {
		id: options.id ?? "task-restore",
		kind: "restore",
		status,
		resourceType: "repository",
		resourceId: repositoryId,
		operationKey: options.snapshotId ?? snapshotId,
		targetAgentId: null,
		input: {
			kind: "restore",
			repositoryId,
			snapshotId: options.snapshotId ?? snapshotId,
			target: "/",
		},
		progress: options.progress ? { kind: "restore", progress: options.progress } : null,
		result: options.result ?? null,
		error: options.error ?? null,
		cancellationRequested: status === "cancelled",
		createdAt: 1711411200000,
		startedAt: 1711411200000,
		updatedAt,
		finishedAt: isTerminal ? updatedAt : null,
	};
};

const snapshotFilesHandler = http.get("/api/v1/repositories/:shortId/snapshots/:snapshotId/files", () => {
	return HttpResponse.json({
		files: [
			{ name: "project", path: "/mnt/project", type: "dir" },
			{ name: "a.txt", path: "/mnt/project/a.txt", type: "file" },
		],
	});
});

const renderRestoreForm = (queryClient = createTestQueryClient()) => {
	const taskOptions = restoreTasksOptions(repositoryId, snapshotId);
	const cachedTasks = queryClient.getQueryData(taskOptions.queryKey);
	if (cachedTasks === undefined) {
		queryClient.setQueryData(taskOptions.queryKey, []);
	}

	return render(
		<RestoreForm
			repository={fromAny({ shortId: repositoryId, name: "Repo 1" })}
			snapshot={snapshotFixture(snapshotId, { queryBasePath: "/mnt/project", displayBasePath: "/mnt" })}
			returnPath={`/repositories/${repositoryId}/${snapshotId}`}
		/>,
		{ queryClient },
	);
};

const renderRestoreFormWithPrefetchedTask = async (task: TaskResponse) => {
	server.use(
		http.get("/api/v1/tasks", () => HttpResponse.json([task])),
		snapshotFilesHandler,
	);
	const queryClient = createTestQueryClient();
	await queryClient.ensureQueryData(restoreTasksOptions(repositoryId, snapshotId));
	renderRestoreForm(queryClient);

	await waitFor(() => {
		expect(MockEventSource.instances).toHaveLength(1);
	});

	return MockEventSource.instances[0];
};

beforeEach(() => {
	permissions.localFilesystem = true;
	MockEventSource.reset();
	globalThis.EventSource = MockEventSource as unknown as typeof EventSource;
	server.use(http.get("/api/v1/tasks", () => HttpResponse.json([])));
});

afterEach(() => {
	globalThis.EventSource = originalEventSource;
	cleanup();
	MockEventSource.reset();
});

describe("RestoreForm", () => {
	test("explains how to enable source restores inside the unavailable original location", async () => {
		server.use(snapshotFilesHandler);
		render(
			<RestoreForm
				repository={fromAny({ shortId: repositoryId, name: "Repo 1" })}
				snapshot={snapshotFixture(snapshotId, {
					serverOriginalLocationUnavailableReason: "Choose a server folder.",
					sourceMachine: {
						status: "unavailable",
						name: null,
						reason: "NAS has no restore-enabled folders.",
						needsSetup: true,
					},
				})}
				returnPath="/repositories/repo-1"
			/>,
		);

		const original = await screen.findByRole("radio", {
			name: "Original location",
			description: "NAS has no restore-enabled folders.",
		});
		expect(original.hasAttribute("disabled")).toBe(true);
		expect(
			within(screen.getByRole("radiogroup", { name: "Restore destination" })).getAllByRole("radio"),
		).toHaveLength(2);
		expect(screen.getByRole("radio", { name: "A folder on this server", checked: true })).toBeTruthy();

		expect(screen.getByText("sudo zerobyte-agent folders allow-restore")).toBeTruthy();
		expect(screen.getByText("ZEROBYTE_AGENT_ROOTS")).toBeTruthy();
		expect(screen.getByRole("link", { name: "Restore setup guide" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Restore All" }).hasAttribute("disabled")).toBe(true);
	});

	test("keeps the agent isolation instructions when the source has no display name", async () => {
		server.use(snapshotFilesHandler);
		const reason =
			"Update the agent and run zerobyte-agent check on the source machine to verify restore isolation.";
		render(
			<RestoreForm
				repository={fromAny({ shortId: repositoryId, name: "Repo 1" })}
				snapshot={snapshotFixture(snapshotId, {
					serverOriginalLocationUnavailableReason: "Choose a server folder.",
					sourceMachine: { status: "unavailable", name: null, reason, needsSetup: false },
				})}
				returnPath="/repositories/repo-1"
			/>,
		);

		expect(await screen.findByText(reason)).toBeTruthy();
		expect(screen.getByRole("radio", { name: "Original location" }).hasAttribute("disabled")).toBe(true);
		expect(screen.getByRole("radio", { name: "A folder on this server", checked: true })).toBeTruthy();
	});

	test("shared mode gives no server fallback when the snapshot has no source machine", async () => {
		permissions.localFilesystem = false;
		server.use(snapshotFilesHandler);
		render(
			<RestoreForm
				repository={fromAny({ shortId: repositoryId, name: "Repo 1" })}
				snapshot={snapshotFixture(snapshotId)}
				returnPath="/repositories/repo-1"
			/>,
		);

		expect(await screen.findByText(/Restores to the server are disabled/)).toBeTruthy();
		expect(screen.queryByRole("radio", { name: "A folder on this server" })).toBeNull();
		expect(screen.queryByRole("radio", { name: "Original location" })).toBeNull();
	});

	test("an offline source disables its destinations and falls back to a server folder", async () => {
		server.use(snapshotFilesHandler);
		render(
			<RestoreForm
				repository={fromAny({ shortId: repositoryId, name: "Repo 1" })}
				snapshot={snapshotFixture(snapshotId, {
					sourceMachine: { status: "unavailable", name: "NAS", reason: "NAS is offline.", needsSetup: false },
				})}
				returnPath="/repositories/repo-1"
			/>,
		);

		const original = await screen.findByRole("radio", {
			name: "Original location",
			description: "NAS is offline.",
		});
		expect(original.hasAttribute("disabled")).toBe(true);
		expect(screen.getByRole("radio", { name: "Another folder on NAS" }).hasAttribute("disabled")).toBe(true);
		expect(screen.getByRole("radio", { name: "A folder on this server", checked: true })).toBeTruthy();
		expect(screen.queryByText("sudo zerobyte-agent folders allow-restore")).toBeNull();
	});

	test.each(["original", "custom", "hosted"])("submits the %s source-machine destination", async (location) => {
		let restoreBody: unknown;
		server.use(
			snapshotFilesHandler,
			http.post("/api/v1/repositories/:shortId/restore", async ({ request }) => {
				restoreBody = await request.json();
				return HttpResponse.json({ restoreId: "task-restore", status: "started" }, { status: 202 });
			}),
		);

		render(
			<RestoreForm
				repository={fromAny({
					shortId: repositoryId,
					name: "Repo 1",
					agentId: location === "hosted" ? "nas" : "local",
				})}
				snapshot={snapshotFixture(snapshotId, {
					serverOriginalLocationUnavailableReason: "Choose a server folder.",
					sourceMachine: {
						status: "available",
						id: "nas",
						name: "NAS",
						roots: [{ id: "recovery", label: "Recovery" }],
						originalLocationUnavailableReason: null,
					},
				})}
				returnPath="/repositories/repo-1"
			/>,
		);

		expect(await screen.findByRole("radio", { name: "Original location", checked: true })).toBeTruthy();
		if (location === "hosted") {
			expect(screen.queryByRole("radio", { name: "A folder on this server" })).toBeNull();
			expect(screen.getByRole("button", { name: "Download All" }).hasAttribute("disabled")).toBe(true);
		}
		if (location === "custom") {
			await userEvent.click(screen.getByRole("radio", { name: "Another folder on NAS" }));
			await userEvent.type(screen.getByRole("textbox", { name: "Subfolder (optional)" }), "photos");
		}
		await userEvent.click(screen.getByRole("button", { name: "Restore All" }));

		await waitFor(() =>
			expect(restoreBody).toEqual({
				snapshotId,
				targetAgentId: "nas",
				...(location === "custom" && { targetFolder: { rootId: "recovery", relativePath: "photos" } }),
				overwrite: "always",
			}),
		);
	});

	test("requires a chosen server folder when the snapshot source is not on this server", async () => {
		let restoreBody: unknown;
		server.use(
			snapshotFilesHandler,
			http.get("/api/v1/volumes/filesystem/browse", () =>
				HttpResponse.json({
					path: "/",
					directories: [{ name: "restore-target", path: "/restore-target", type: "dir" }],
				}),
			),
			http.post("/api/v1/repositories/:shortId/restore", async ({ request }) => {
				restoreBody = await request.json();
				return HttpResponse.json({ restoreId: "task-restore", status: "started" }, { status: 202 });
			}),
		);
		render(
			<RestoreForm
				repository={fromAny({ shortId: repositoryId, name: "Repo 1" })}
				snapshot={snapshotFixture(snapshotId, {
					queryBasePath: "/mnt/project",
					displayBasePath: "/",
					serverOriginalLocationUnavailableReason:
						"This snapshot's source is not on this server. Restore the files to a folder on this server, or download them.",
				})}
				returnPath="/repositories/repo-1"
			/>,
		);

		expect((await screen.findByRole("radio", { name: "Original location" })).hasAttribute("disabled")).toBe(true);
		expect(screen.getByRole("radio", { name: "A folder on this server", checked: true })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Restore All" }).hasAttribute("disabled")).toBe(true);
		expect(screen.getByRole("button", { name: "Download All" }).hasAttribute("disabled")).toBe(false);
		expect(screen.getByText("No folder selected")).toBeTruthy();

		await userEvent.click(screen.getByRole("button", { name: "Change" }));
		await userEvent.click(await screen.findByRole("button", { name: "restore-target" }));
		await userEvent.click(screen.getByRole("button", { name: "Restore All" }));
		await waitFor(() =>
			expect(restoreBody).toEqual({
				snapshotId,
				targetPath: "/restore-target",
				overwrite: "always",
			}),
		);
	});

	test("exposes the selected restore destination for a known local source", async () => {
		server.use(snapshotFilesHandler);
		renderRestoreForm();

		const original = screen.getByRole<HTMLInputElement>("radio", { name: "Original location" });
		const custom = screen.getByRole<HTMLInputElement>("radio", { name: "A folder on this server" });
		expect(original.checked).toBe(true);
		await userEvent.click(custom);
		expect(custom.checked).toBe(true);
		expect(original.checked).toBe(false);
	});

	test("recovers the active restore from the cached exact filtered collection", async () => {
		const taskStream = await renderRestoreFormWithPrefetchedTask(createRestoreTask());

		const restoreButton = await screen.findByRole("button", { name: "Cancel restore" });
		expect(restoreButton.hasAttribute("disabled")).toBe(false);
		expect(screen.getByText("Restore in progress")).toBeTruthy();
		expect(taskStream?.url).toBe("/api/v1/tasks/events");
		expect(MockEventSource.instances).toHaveLength(1);
	});

	test("cancels the exact active restore task", async () => {
		let cancelledRestoreId: string | undefined;
		server.use(
			http.post("/api/v1/tasks/:taskId/cancel", ({ params }) => {
				cancelledRestoreId = String(params.taskId);
				return HttpResponse.json({ status: "cancelling" }, { status: 202 });
			}),
		);
		await renderRestoreFormWithPrefetchedTask(createRestoreTask({ id: "restore-task-123" }));

		await userEvent.click(screen.getByRole("button", { name: "Cancel restore" }));

		await waitFor(() => {
			expect(cancelledRestoreId).toBe("restore-task-123");
		});
	});

	test("renders canonical task progress from the exact filtered stream", async () => {
		const activeRestore = createRestoreTask();
		const taskStream = await renderRestoreFormWithPrefetchedTask(activeRestore);

		taskStream?.emit(
			taskChangedEventName,
			createRestoreTask({
				progress: {
					message_type: "status",
					seconds_elapsed: 2,
					percent_done: 0.25,
					total_files: 4,
					files_restored: 1,
					total_bytes: 400,
					bytes_restored: 100,
				},
				updatedAt: activeRestore.updatedAt + 1,
			}),
		);

		expect(await screen.findByText("25%")).toBeTruthy();
		expect(screen.getByText("1 / 4")).toBeTruthy();
		expect(screen.getByText("2s")).toBeTruthy();
		expect(screen.getByText("50 B/s")).toBeTruthy();
		expect(MockEventSource.instances).toHaveLength(1);
	});

	test("keeps restoring feedback until the started task is reconciled", async () => {
		let resolveRestoreResponse: (response: Response) => void = () => {};
		const pendingRestoreResponse = new Promise<Response>((resolve) => {
			resolveRestoreResponse = resolve;
		});
		server.use(
			snapshotFilesHandler,
			http.post("/api/v1/repositories/:shortId/restore", () => pendingRestoreResponse),
		);
		const { queryClient } = renderRestoreForm();

		await userEvent.click(screen.getByRole("button", { name: "Restore All" }));

		const restoreButton = await screen.findByRole("button", { name: "Restoring..." });
		expect(restoreButton.hasAttribute("disabled")).toBe(true);
		expect(screen.getByText("Restore in progress")).toBeTruthy();

		resolveRestoreResponse(HttpResponse.json({ restoreId: "task-restore", status: "started" }, { status: 202 }));
		await waitFor(() => {
			expect(queryClient.getMutationCache().getAll()[0]?.state.status).toBe("success");
		});

		expect(screen.getByRole("button", { name: "Cancel restore" }).hasAttribute("disabled")).toBe(false);
		expect(screen.queryByRole("button", { name: "Restore All" })).toBeNull();

		await waitFor(() => {
			expect(
				MockEventSource.instances.some(
					(eventSource) => eventSource.url === "/api/v1/tasks/task-restore/events",
				),
			).toBe(true);
		});
		MockEventSource.instances
			.find((eventSource) => eventSource.url === "/api/v1/tasks/task-restore/events")
			?.emit(taskChangedEventName, createRestoreTask());

		expect(await screen.findByRole("button", { name: "Cancel restore" })).toBeTruthy();
	});

	test("uses the newest task update across the exact and filtered streams", async () => {
		server.use(
			snapshotFilesHandler,
			http.post("/api/v1/repositories/:shortId/restore", () =>
				HttpResponse.json({ restoreId: "task-restore", status: "started" }, { status: 202 }),
			),
		);
		renderRestoreForm();

		await userEvent.click(screen.getByRole("button", { name: "Restore All" }));
		await waitFor(() => {
			expect(MockEventSource.instances).toHaveLength(2);
		});

		const exactStream = MockEventSource.instances.find(
			(eventSource) => eventSource.url === "/api/v1/tasks/task-restore/events",
		);
		const filteredStream = MockEventSource.instances.find(
			(eventSource) => eventSource.url === "/api/v1/tasks/events",
		);
		exactStream?.emit(taskChangedEventName, createRestoreTask({ updatedAt: 1711411200001 }));
		filteredStream?.emit(
			taskChangedEventName,
			createRestoreTask({ status: "succeeded", updatedAt: 1711411200002 }),
		);

		expect(await screen.findByText("Restore completed")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Cancel restore" })).toBeNull();
	});

	test.each([
		{
			status: "succeeded" as const,
			result: {
				kind: "restore" as const,
				result: {
					message_type: "summary" as const,
					files_restored: 4,
					files_skipped: 0,
				},
			},
			error: null,
			title: "Restore completed",
			description: "Snapshot snap-1 was restored successfully.",
		},
		{
			status: "failed" as const,
			result: null,
			error: "Restic restore failed",
			title: "Restore failed",
			description: "Restic restore failed",
		},
		{
			status: "cancelled" as const,
			result: null,
			error: null,
			title: "Restore cancelled",
			description: "Restore of snapshot snap-1 was cancelled.",
		},
		{
			status: "stale" as const,
			result: null,
			error: "Zerobyte was restarted before this task completed",
			title: "Restore failed",
			description: "Zerobyte was restarted before this task completed",
		},
	])(
		"clears restoring state and shows $status terminal feedback",
		async ({ status, result, error, title, description }) => {
			const activeRestore = createRestoreTask();
			const taskStream = await renderRestoreFormWithPrefetchedTask(activeRestore);

			taskStream?.emit(
				taskChangedEventName,
				createRestoreTask({
					status,
					result,
					error,
					updatedAt: activeRestore.updatedAt + 1,
				}),
			);

			expect(await screen.findByRole("alertdialog", { name: title, description })).toBeTruthy();
			expect(screen.queryByText("Restore in progress")).toBeNull();

			await userEvent.click(screen.getByRole("button", { name: "OK" }));
			const restoreButton = await screen.findByRole("button", { name: "Restore All" });
			expect(restoreButton.hasAttribute("disabled")).toBe(false);
		},
	);

	test("resets restore lifecycle state when the repository snapshot scope changes", async () => {
		server.use(snapshotFilesHandler);
		const repository: Repository = fromAny({ shortId: repositoryId, name: "Repo 1" });
		const { rerender } = render(
			<RestoreSnapshotPage
				repository={repository}
				snapshot={snapshotFixture("snap-1")}
				returnPath="/repositories/repo-1"
			/>,
			{ withSuspense: true },
		);
		const firstStreamUrl = "/api/v1/tasks/events";

		await waitFor(() => {
			expect(MockEventSource.instances.some(({ url }) => url === firstStreamUrl)).toBe(true);
		});
		const firstStream = MockEventSource.instances.find(({ url }) => url === firstStreamUrl);
		firstStream?.emit(taskChangedEventName, createRestoreTask());
		firstStream?.emit(taskChangedEventName, createRestoreTask({ status: "succeeded", updatedAt: 1711411200001 }));

		expect(await screen.findByText("Restore completed")).toBeTruthy();

		rerender(
			<RestoreSnapshotPage
				repository={repository}
				snapshot={snapshotFixture("snap-2")}
				returnPath="/repositories/repo-1"
			/>,
		);

		await waitFor(() => {
			expect(firstStream?.close).toHaveBeenCalledOnce();
			expect(screen.queryByText("Restore completed")).toBeNull();
		});
	});

	test("restores the selected ancestor folder path from a broader display root", async () => {
		let restoreRequestBody: unknown;

		server.use(
			http.get("/api/v1/repositories/:shortId/snapshots/:snapshotId/files", () => {
				return HttpResponse.json({
					files: [
						{ name: "subdir", path: "/mnt/project/subdir", type: "dir" },
						{ name: "deep.tx", path: "/mnt/project/subdir/deep.tx", type: "file" },
					],
				});
			}),
			http.post("/api/v1/repositories/:shortId/restore", async ({ request }) => {
				restoreRequestBody = await request.json();
				return HttpResponse.json({
					success: true,
					message: "Snapshot restored successfully",
					filesRestored: 1,
					filesSkipped: 0,
				});
			}),
		);

		render(
			<RestoreForm
				repository={fromAny({ shortId: "repo-1", name: "Repo 1" })}
				snapshot={snapshotFixture("snap-1", { queryBasePath: "/mnt/project/subdir", displayBasePath: "/mnt" })}
				returnPath="/repositories/repo-1/snap-1"
			/>,
			{ withSuspense: true },
		);

		const row = await screen.findByRole("button", { name: "project" });
		await userEvent.click(within(row).getByRole("checkbox"));
		await userEvent.click(screen.getByRole("button", { name: "Restore 1 item" }));

		await waitFor(() => {
			expect(restoreRequestBody).toEqual({
				snapshotId: "snap-1",
				include: ["/mnt/project"],
				selectedItemKind: "dir",
				overwrite: "always",
			});
		});
	});

	test("restores the selected full path when the display root is unrelated", async () => {
		let restoreRequestBody: unknown;

		server.use(
			http.get("/api/v1/repositories/:shortId/snapshots/:snapshotId/files", () => {
				return HttpResponse.json({
					files: [
						{ name: "project", path: "/mnt/project", type: "dir" },
						{ name: "a.txt", path: "/mnt/project/a.txt", type: "file" },
					],
				});
			}),
			http.post("/api/v1/repositories/:shortId/restore", async ({ request }) => {
				restoreRequestBody = await request.json();
				return HttpResponse.json({
					success: true,
					message: "Snapshot restored successfully",
					filesRestored: 1,
					filesSkipped: 0,
				});
			}),
			http.get("/api/v1/volumes/filesystem/browse", () => {
				return HttpResponse.json({
					path: "/",
					directories: [{ name: "restore-target", path: "/restore-target", type: "dir" }],
				});
			}),
		);

		render(
			<RestoreForm
				repository={fromAny({ shortId: "repo-1", name: "Repo 1" })}
				snapshot={snapshotFixture("snap-1", {
					queryBasePath: "/mnt/project",
					displayBasePath: "/other/root",
					serverOriginalLocationUnavailableReason:
						"This snapshot was created from paths that do not match its current linked volume. Restore it to a custom location instead.",
				})}
				returnPath="/repositories/repo-1/snap-1"
			/>,
			{ withSuspense: true },
		);

		expect(
			await screen.findByText(
				"This snapshot was created from paths that do not match its current linked volume. Restore it to a custom location instead.",
			),
		).toBeTruthy();
		expect(screen.getByRole("radio", { name: "Original location" }).hasAttribute("disabled")).toBe(true);
		expect(screen.getByRole("button", { name: "Restore All" }).hasAttribute("disabled")).toBe(true);

		await userEvent.click(screen.getByRole("button", { name: "Change" }));
		await userEvent.click(await screen.findByRole("button", { name: "restore-target" }));
		await waitFor(() => {
			expect(screen.getByRole("button", { name: "Restore All" }).hasAttribute("disabled")).toBe(false);
		});

		const row = await screen.findByRole("button", { name: "mnt" });
		await userEvent.click(within(row).getByRole("checkbox"));
		await waitFor(() => {
			expect(screen.getByRole("button", { name: "Restore 1 item" }).hasAttribute("disabled")).toBe(false);
		});

		await userEvent.click(screen.getByRole("button", { name: "Restore 1 item" }));

		await waitFor(() => {
			expect(restoreRequestBody).toEqual({
				snapshotId: "snap-1",
				include: ["/mnt"],
				selectedItemKind: "dir",
				targetPath: "/restore-target",
				overwrite: "always",
			});
		});
	});

	test("restores to a custom location only when the volume is mounted read-only", async () => {
		let restoreRequestBody: unknown;

		server.use(
			snapshotFilesHandler,
			http.post("/api/v1/repositories/:shortId/restore", async ({ request }) => {
				restoreRequestBody = await request.json();
				return HttpResponse.json({
					success: true,
					message: "Snapshot restored successfully",
					filesRestored: 1,
					filesSkipped: 0,
				});
			}),
			http.get("/api/v1/volumes/filesystem/browse", () => {
				return HttpResponse.json({
					path: "/",
					directories: [{ name: "restore-target", path: "/restore-target", type: "dir" }],
				});
			}),
		);

		render(
			<RestoreForm
				repository={fromAny({ shortId: "repo-1", name: "Repo 1" })}
				snapshot={snapshotFixture("snap-1", {
					queryBasePath: "/mnt/project",
					displayBasePath: "/mnt",
					serverOriginalLocationUnavailableReason:
						"The volume backing this backup is mounted read-only. Restoring to the original location is unavailable. Restore it to a custom location, or download it instead.",
				})}
				returnPath="/repositories/repo-1/snap-1"
			/>,
			{ withSuspense: true },
		);

		expect(
			await screen.findByText(
				"The volume backing this backup is mounted read-only. Restoring to the original location is unavailable. Restore it to a custom location, or download it instead.",
			),
		).toBeTruthy();
		expect(screen.getByRole("radio", { name: "Original location" }).hasAttribute("disabled")).toBe(true);
		expect(screen.getByRole("button", { name: "Restore All" }).hasAttribute("disabled")).toBe(true);

		await userEvent.click(screen.getByRole("button", { name: "Change" }));
		await userEvent.click(await screen.findByRole("button", { name: "restore-target" }));
		await waitFor(() => {
			expect(screen.getByRole("button", { name: "Restore All" }).hasAttribute("disabled")).toBe(false);
		});

		const row = await screen.findByRole("button", { name: "project" });
		await userEvent.click(within(row).getByRole("checkbox"));
		await waitFor(() => {
			expect(screen.getByRole("button", { name: "Restore 1 item" }).hasAttribute("disabled")).toBe(false);
		});

		await userEvent.click(screen.getByRole("button", { name: "Restore 1 item" }));

		await waitFor(() => {
			expect(restoreRequestBody).toEqual({
				snapshotId: "snap-1",
				include: ["/mnt/project"],
				selectedItemKind: "dir",
				targetPath: "/restore-target",
				overwrite: "always",
			});
		});
	});
});
