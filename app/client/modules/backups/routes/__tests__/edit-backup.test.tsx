import { afterEach, expect, test, vi } from "vitest";
import type { RetentionPolicy } from "~/schemas/retention";
import { HttpResponse, http, server } from "~/test/msw/server";
import { cleanup, fireEvent, render, screen, userEvent } from "~/test/test-utils";

const navigateMock = vi.fn(async () => {});

vi.mock("@tanstack/react-router", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tanstack/react-router")>();

	return {
		...actual,
		useNavigate: (() => navigateMock) as typeof actual.useNavigate,
	};
});

import { EditBackupPage } from "../edit-backup";

const repository = { shortId: "repo-1", name: "Repo 1", type: "local" };
const volume = {
	id: "volume-1",
	shortId: "vol-1",
	name: "Volume 1",
	config: { backend: "directory", path: "/mnt" },
	sourceKind: "managed",
	agentId: "local",
};
const volumeFilesResponse = {
	files: [{ name: "project", path: "/project", type: "directory" }],
	path: "/",
	offset: 0,
	limit: 100,
	total: 1,
	hasMore: false,
};

const renderEditBackupPage = ({
	enabled,
	cronExpression,
	retentionPolicy = null,
	maxRetries,
	retryDelay,
}: {
	enabled: boolean;
	cronExpression: string;
	retentionPolicy?: RetentionPolicy | null;
	maxRetries?: number;
	retryDelay?: number;
}) => {
	const submittedBody = new Promise<Record<string, unknown>>((resolve) => {
		server.use(
			http.get("/api/v1/backups/:shortId", () => {
				return HttpResponse.json({
					shortId: "backup-1",
					name: "Backup 1",
					enabled,
					repository,
					volume,
					cronExpression,
					retentionPolicy,
					includePaths: ["/project"],
					includePatterns: [],
					excludePatterns: [],
					excludeIfPresent: [],
					oneFileSystem: false,
					customResticParams: [],
					compressionMode: null,
					backupWebhooks: null,
					maxRetries,
					retryDelay,
				});
			}),
			http.get("/api/v1/repositories", () => {
				return HttpResponse.json([repository]);
			}),
			http.get("/api/v1/volumes/:shortId/files", () => {
				return HttpResponse.json(volumeFilesResponse);
			}),
			http.patch("/api/v1/backups/:shortId", async ({ request }) => {
				const body = (await request.json()) as Record<string, unknown>;
				resolve(body);

				return HttpResponse.json({
					shortId: "backup-1",
					volume,
					repository,
					...body,
				});
			}),
		);
	});

	render(<EditBackupPage backupId="backup-1" />, { withSuspense: true });

	return { submittedBody };
};

afterEach(() => {
	navigateMock.mockClear();
	cleanup();
});

test("submits the computed cron expression when saving a daily schedule", async () => {
	const { submittedBody } = renderEditBackupPage({ enabled: true, cronExpression: "0 2 * * *" });

	await userEvent.click(await screen.findByRole("button", { name: "Update schedule" }));

	await expect(submittedBody).resolves.toMatchObject({
		frequency: "daily",
		enabled: true,
		cronExpression: "00 02 * * *",
		compressionMode: null,
	});
});

test("disables the schedule when switching an enabled custom cron schedule to manual only", async () => {
	const { submittedBody } = renderEditBackupPage({ enabled: true, cronExpression: "*/13 * * * *" });

	const nativeFrequencySelect = (await screen.findAllByRole("combobox"))
		.at(1)
		?.parentElement?.querySelector('select[aria-hidden="true"]');
	if (!(nativeFrequencySelect instanceof HTMLSelectElement)) {
		throw new Error("Expected hidden native select for frequency field");
	}

	fireEvent.change(nativeFrequencySelect, { target: { value: "manual" } });
	await userEvent.click(screen.getByRole("button", { name: "Update schedule" }));

	await expect(submittedBody).resolves.toMatchObject({
		frequency: "manual",
		enabled: false,
		cronExpression: "",
	});
});

test("preserves a disabled schedule when saving a non-manual frequency", async () => {
	const { submittedBody } = renderEditBackupPage({ enabled: false, cronExpression: "0 2 * * *" });

	await userEvent.click(await screen.findByRole("button", { name: "Update schedule" }));

	await expect(submittedBody).resolves.toMatchObject({
		frequency: "daily",
		enabled: false,
		cronExpression: "00 02 * * *",
	});
});

test("previews and submits only active rules under the retention policy", async () => {
	const { submittedBody } = renderEditBackupPage({
		enabled: true,
		cronExpression: "0 2 * * *",
		retentionPolicy: { keepLast: 3, keepDaily: 7, keepWithinDuration: "30d" },
	});

	fireEvent.change(await screen.findByLabelText("Keep daily"), { target: { value: "0" } });
	fireEvent.change(screen.getByLabelText("Keep within duration"), { target: { value: " 90d " } });
	expect(await screen.findByText("3 last, within 90d")).toBeTruthy();
	await userEvent.click(screen.getByRole("button", { name: "Update schedule" }));

	const body = await submittedBody;
	expect(body.retentionPolicy).toEqual({ keepLast: 3, keepWithinDuration: "90d" });
	expect(body).not.toHaveProperty("keepLast");
	expect(body).not.toHaveProperty("keepWithinDuration");
});

test("submits an empty retention policy when clearing the last keep value", async () => {
	const { submittedBody } = renderEditBackupPage({
		enabled: true,
		cronExpression: "0 2 * * *",
		retentionPolicy: { keepDaily: 7 },
	});

	const keepDailyInput = await screen.findByLabelText("Keep daily");
	if (!(keepDailyInput instanceof HTMLInputElement)) {
		throw new Error("Expected Keep daily field to be an input");
	}
	expect(keepDailyInput.value).toBe("7");

	await userEvent.clear(keepDailyInput);
	expect(keepDailyInput.value).toBe("");

	await userEvent.click(screen.getByRole("button", { name: "Update schedule" }));

	await expect(submittedBody).resolves.toMatchObject({
		retentionPolicy: {},
	});
});

test.each([
	{ name: "keeps an unchanged", typed: null, expected: { keepDaily: 7, keepWithinDuration: "30d" } },
	{ name: "trims and updates", typed: " 1y6m ", expected: { keepDaily: 7, keepWithinDuration: "1y6m" } },
	{ name: "removes a cleared", typed: "", expected: { keepDaily: 7 } },
])("$name keep within duration", async ({ typed, expected }) => {
	const { submittedBody } = renderEditBackupPage({
		enabled: true,
		cronExpression: "0 2 * * *",
		retentionPolicy: { keepDaily: 7, keepWithinDuration: "30d" },
	});

	const input = await screen.findByLabelText<HTMLInputElement>("Keep within duration");
	expect(input.value).toBe("30d");

	if (typed !== null) {
		fireEvent.change(input, { target: { value: typed } });
	}
	await userEvent.click(screen.getByRole("button", { name: "Update schedule" }));

	const body = await submittedBody;
	expect(body.retentionPolicy).toEqual(expected);
});

test("submits an empty retention policy when clearing the only keep within duration", async () => {
	const { submittedBody } = renderEditBackupPage({
		enabled: true,
		cronExpression: "0 2 * * *",
		retentionPolicy: { keepWithinDuration: "30d" },
	});

	await userEvent.clear(await screen.findByLabelText("Keep within duration"));
	await userEvent.click(screen.getByRole("button", { name: "Update schedule" }));

	const body = await submittedBody;
	expect(body.retentionPolicy).toEqual({});
});

test("does not submit an invalid keep within duration", async () => {
	const onSubmitted = vi.fn();
	const { submittedBody } = renderEditBackupPage({ enabled: true, cronExpression: "0 2 * * *" });
	void submittedBody.then(onSubmitted);

	await userEvent.type(await screen.findByLabelText("Keep within duration"), "2w");
	await userEvent.click(screen.getByRole("button", { name: "Update schedule" }));

	expect(await screen.findByText(/Use a duration like 90d/)).toBeTruthy();
	expect(onSubmitted).not.toHaveBeenCalled();
});

test("clears optional advanced numeric fields visually", async () => {
	const { submittedBody } = renderEditBackupPage({
		enabled: true,
		cronExpression: "0 2 * * *",
		maxRetries: 2,
		retryDelay: 15,
	});

	await userEvent.click(await screen.findByText("Advanced"));

	const maxRetriesInput = screen.getByLabelText("Maximum retries");
	const retryDelayInput = screen.getByLabelText("Retry delay");
	if (!(maxRetriesInput instanceof HTMLInputElement) || !(retryDelayInput instanceof HTMLInputElement)) {
		throw new Error("Expected advanced numeric fields to be inputs");
	}

	expect(maxRetriesInput.value).toBe("2");
	expect(retryDelayInput.value).toBe("15");

	await userEvent.clear(maxRetriesInput);
	await userEvent.clear(retryDelayInput);

	expect(maxRetriesInput.value).toBe("");
	expect(retryDelayInput.value).toBe("");

	await userEvent.click(screen.getByRole("button", { name: "Update schedule" }));

	const body = await submittedBody;
	expect("maxRetries" in body).toBe(false);
	expect("retryDelay" in body).toBe(false);
});

test("submits webhook headers and body as plain config values", async () => {
	const { submittedBody } = renderEditBackupPage({ enabled: true, cronExpression: "0 2 * * *" });

	await userEvent.click(await screen.findByText("Advanced"));
	await userEvent.type(screen.getByLabelText("Pre-backup webhook"), "http://localhost:8080/stop");
	await userEvent.click(screen.getAllByLabelText("Skip TLS certificate verification")[0]);
	fireEvent.change(screen.getByLabelText("Pre-backup webhook headers"), {
		target: { value: "Authorization: Bearer stop-token" },
	});
	fireEvent.change(screen.getByLabelText("Pre-backup webhook body"), {
		target: { value: '{"action":"stop"}' },
	});
	await userEvent.click(screen.getByRole("button", { name: "Update schedule" }));

	await expect(submittedBody).resolves.toMatchObject({
		backupWebhooks: {
			pre: {
				url: "http://localhost:8080/stop",
				headers: ["Authorization: Bearer stop-token"],
				body: '{"action":"stop"}',
				insecureTls: true,
			},
			post: null,
		},
	});
});
