import { useQuery } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";
import { listBackupSchedulesOptions } from "~/client/api-client/@tanstack/react-query.gen";
import { HttpResponse, http, server } from "~/test/msw/server";
import { cleanup, createTestQueryClient, render, screen, userEvent, waitFor, within } from "~/test/test-utils";
import type { BackupJob } from "../../lib/backup-jobs";
import { useJobActions } from "../../lib/use-job-actions";
import { BackupJobsTable } from "../backup-jobs-table";

vi.mock("@tanstack/react-router", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tanstack/react-router")>();

	return {
		...actual,
		useNavigate: (() => vi.fn(async () => {})) as typeof actual.useNavigate,
		Link: (({ children }: { children: React.ReactNode }) => (
			<a href="/backups">{children}</a>
		)) as typeof actual.Link,
	};
});

vi.mock("~/client/hooks/use-root-loader-data", () => ({
	useRootLoaderData: () => ({
		locale: "en-US",
		timeZone: "UTC",
		dateFormat: "MM/DD/YYYY",
		timeFormat: "24h",
		now: Date.UTC(2026, 0, 15, 12),
	}),
}));

const createJob = (overrides: Partial<BackupJob>): BackupJob => ({
	shortId: "job-1",
	name: "Nightly",
	enabled: true,
	status: "success",
	isRunning: false,
	sourceLabel: "documents",
	repositoryId: "repo-1",
	repositoryName: "Primary",
	cron: "0 2 * * *",
	lastBackupAt: null,
	nextBackupAt: null,
	notifications: [],
	mirrors: [],
	...overrides,
});

const jobs = [
	createJob({ shortId: "job-1", name: "Nightly" }),
	createJob({ shortId: "job-2", name: "Photos", repositoryId: "repo-2", repositoryName: "Offsite", enabled: false }),
	createJob({ shortId: "job-3", name: "On demand", cron: "", enabled: false }),
];

const Harness = ({ jobs: shownJobs = jobs }: { jobs?: BackupJob[] }) => {
	const actions = useJobActions(0);

	return <BackupJobsTable jobs={shownJobs.map(actions.resolveJob)} actions={actions} />;
};

const SchedulesHarness = () => {
	const { data: schedules = [], dataUpdatedAt } = useQuery({ ...listBackupSchedulesOptions() });
	const actions = useJobActions(dataUpdatedAt);

	const shownJobs = schedules.map((schedule) =>
		actions.resolveJob(createJob({ shortId: schedule.shortId, name: schedule.name, enabled: schedule.enabled })),
	);

	return <BackupJobsTable jobs={shownJobs} actions={actions} />;
};

const recordEnabledUpdates = (response: () => Promise<void> = async () => {}) => {
	const updates: Array<{ shortId: string; body: unknown }> = [];

	server.use(
		http.patch("/api/v1/backups/:shortId/enabled", async ({ params, request }) => {
			updates.push({ shortId: String(params.shortId), body: await request.json() });
			await response();
			return HttpResponse.json({ success: true });
		}),
	);

	return updates;
};

afterEach(() => {
	cleanup();
});

test("pausing a job from its row sends only the enabled state", async () => {
	const updates = recordEnabledUpdates();
	render(<Harness />);

	await userEvent.click(screen.getByRole("switch", { name: "Pause Nightly" }));

	await waitFor(() => expect(updates).toHaveLength(1));
	expect(updates[0]).toEqual({ shortId: "job-1", body: { enabled: false } });
	expect(screen.getByRole("switch", { name: "Enable Nightly" })).toBeTruthy();
});

test("a job cannot be toggled again while its previous toggle is still saving", async () => {
	let finishFirstRequest = () => {};
	const firstRequest = new Promise<void>((resolve) => {
		finishFirstRequest = resolve;
	});
	const updates = recordEnabledUpdates(() => firstRequest);
	render(<Harness />);

	await userEvent.click(screen.getByRole("switch", { name: "Pause Nightly" }));
	await waitFor(() => expect(updates).toHaveLength(1));

	expect(screen.getByRole("switch", { name: "Enable Nightly" }).hasAttribute("disabled")).toBe(true);

	await userEvent.click(screen.getByRole("checkbox", { name: "Select Nightly" }));
	await userEvent.click(screen.getByRole("button", { name: "Enable" }));
	finishFirstRequest();

	await waitFor(() =>
		expect(screen.getByRole("switch", { name: "Enable Nightly" }).hasAttribute("disabled")).toBe(false),
	);
	expect(updates).toEqual([{ shortId: "job-1", body: { enabled: false } }]);
});

test("enabling the selection skips jobs that are already enabled or have no schedule", async () => {
	const updates = recordEnabledUpdates();
	render(<Harness />);

	await userEvent.click(screen.getByRole("checkbox", { name: "Select all" }));
	await userEvent.click(screen.getByRole("button", { name: "Enable" }));

	await waitFor(() => expect(updates).toHaveLength(1));
	expect(updates[0]).toMatchObject({ shortId: "job-2", body: { enabled: true } });
});

test("a job without a schedule cannot be enabled from the table", () => {
	render(<Harness />);

	expect(screen.getByRole("switch", { name: "Enable On demand" }).hasAttribute("disabled")).toBe(true);
});

test("searching narrows the rows to matching jobs", async () => {
	render(<Harness />);

	await userEvent.type(screen.getByPlaceholderText("Search…"), "offsite");

	const rows = within(screen.getByRole("table")).getAllByRole("row");
	expect(rows).toHaveLength(2);
	expect(screen.getByText("Photos")).toBeTruthy();
	expect(screen.queryByText("Nightly")).toBeNull();
});

test("starts a backup for every selected job that is not already running", async () => {
	const started: string[] = [];
	server.use(
		http.post("/api/v1/backups/:shortId/run", ({ params }) => {
			started.push(String(params.shortId));
			return HttpResponse.json({ taskId: `task-${String(params.shortId)}`, status: "started" }, { status: 202 });
		}),
	);
	render(<Harness />);

	await userEvent.click(screen.getByRole("checkbox", { name: "Select Nightly" }));
	await userEvent.click(screen.getByRole("checkbox", { name: "Select Photos" }));
	await userEvent.click(screen.getByRole("button", { name: "Backup now" }));

	await waitFor(() => expect(started.sort()).toEqual(["job-1", "job-2"]));
});

test("deletes the selected jobs only after confirmation", async () => {
	const deleted: string[] = [];
	server.use(
		http.delete("/api/v1/backups/:shortId", ({ params }) => {
			deleted.push(String(params.shortId));
			return HttpResponse.json({ success: true });
		}),
	);
	render(<Harness />);

	await userEvent.click(screen.getByRole("checkbox", { name: "Select Photos" }));
	await userEvent.click(screen.getByRole("button", { name: "Delete selected jobs" }));

	expect(deleted).toEqual([]);

	await userEvent.click(screen.getByRole("button", { name: "Delete 1 job" }));

	await waitFor(() => expect(deleted).toEqual(["job-2"]));
});

test("deletes the jobs that were confirmed even if the list changes while the dialog is open", async () => {
	const deleted: string[] = [];
	server.use(
		http.delete("/api/v1/backups/:shortId", ({ params }) => {
			deleted.push(String(params.shortId));
			return HttpResponse.json({ success: true });
		}),
	);
	const { rerender } = render(<Harness />);

	await userEvent.click(screen.getByRole("checkbox", { name: "Select Photos" }));
	await userEvent.click(screen.getByRole("button", { name: "Delete selected jobs" }));

	rerender(<Harness jobs={jobs.filter((job) => job.shortId !== "job-2")} />);
	await userEvent.click(screen.getByRole("button", { name: "Delete 1 job" }));

	await waitFor(() => expect(deleted).toEqual(["job-2"]));
});

test("shows notification destinations and mirrors by name", async () => {
	render(
		<Harness
			jobs={[
				createJob({
					notifications: [{ destinationId: 1, name: "Ops Slack" }],
					mirrors: [{ repositoryId: "repo-2", name: "Offsite" }],
				}),
			]}
		/>,
	);

	const [notifyCount, mirrorCount] = screen.getAllByText("1", { selector: "span.text-foreground" });

	await userEvent.hover(notifyCount);
	expect(await screen.findAllByText("Ops Slack")).not.toHaveLength(0);

	await userEvent.hover(mirrorCount);
	expect(await screen.findAllByText("Offsite")).not.toHaveLength(0);
});

test("a schedules fetch that started before a pause does not revert the paused state", async () => {
	let serverEnabled = true;
	let fetchCount = 0;
	let releaseStaleFetch = () => {};

	server.use(
		http.get("/api/v1/backups", async () => {
			const enabled = serverEnabled;
			fetchCount += 1;

			if (fetchCount === 2) {
				await new Promise<void>((resolve) => {
					releaseStaleFetch = resolve;
				});
			}

			return HttpResponse.json([{ shortId: "job-1", name: "Nightly", enabled }]);
		}),
		http.patch("/api/v1/backups/:shortId/enabled", async ({ request }) => {
			const body = (await request.json()) as { enabled: boolean };
			serverEnabled = body.enabled;
			return HttpResponse.json({ success: true });
		}),
	);

	const queryClient = createTestQueryClient();
	render(<SchedulesHarness />, { queryClient });

	const pauseSwitch = await screen.findByRole("switch", { name: "Pause Nightly" });
	void queryClient.invalidateQueries();
	await waitFor(() => expect(fetchCount).toBe(2));

	await userEvent.click(pauseSwitch);
	await waitFor(() => expect(serverEnabled).toBe(false));
	releaseStaleFetch();

	await waitFor(() => {
		expect(fetchCount).toBe(3);
		expect(queryClient.isFetching()).toBe(0);
	});
	expect(screen.getByRole("switch", { name: "Enable Nightly" })).toBeTruthy();
});
