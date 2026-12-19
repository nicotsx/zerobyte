import { afterEach, expect, test, vi } from "vitest";
import { HttpResponse, http, server } from "~/test/msw/server";
import { cleanup, render, screen, userEvent } from "~/test/test-utils";

vi.mock("@tanstack/react-router", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tanstack/react-router")>();

	return {
		...actual,
		useNavigate: (() => vi.fn(async () => {})) as typeof actual.useNavigate,
	};
});

import { CreateBackupPage } from "../create-backup";

const repository = { shortId: "repo-1", name: "Repo 1", type: "local", agentId: "local" };
const volume = {
	id: "volume-1",
	shortId: "vol-1",
	name: "Volume 1",
	config: { backend: "directory", path: "/mnt" },
	sourceKind: "managed",
	agentId: "local",
};

afterEach(cleanup);

test.each([
	{ duration: "90d", expected: { keepWithinDuration: "90d" } },
	{ duration: "   ", expected: undefined },
])("creates a schedule with duration %j", async ({ duration, expected }) => {
	const submittedBody = new Promise<Record<string, unknown>>((resolve) => {
		server.use(
			http.get("/api/v1/volumes", () => HttpResponse.json([volume])),
			http.get("/api/v1/repositories", () => HttpResponse.json([repository])),
			http.get("/api/v1/volumes/:shortId/files", () =>
				HttpResponse.json({ files: [], path: "/", offset: 0, limit: 100, total: 0, hasMore: false }),
			),
			http.post("/api/v1/backups", async ({ request }) => {
				resolve((await request.json()) as Record<string, unknown>);
				return HttpResponse.json({ shortId: "backup-1" }, { status: 201 });
			}),
		);
	});

	render(<CreateBackupPage />, { withSuspense: true });

	await userEvent.click(await screen.findByLabelText("Source"));
	await userEvent.click(await screen.findByRole("option", { name: /Volume 1/ }));

	await userEvent.type(await screen.findByLabelText("Backup name"), "Backup 1");
	const [, repositorySelect, frequencySelect] = screen.getAllByRole("combobox");
	await userEvent.click(repositorySelect);
	await userEvent.click(await screen.findByRole("option", { name: /Repo 1/ }));
	await userEvent.click(frequencySelect);
	await userEvent.click(await screen.findByRole("option", { name: "Manual only" }));
	await userEvent.type(screen.getByLabelText("Keep within duration"), duration);
	await userEvent.click(screen.getByRole("button", { name: "Create" }));

	const body = await submittedBody;
	expect(body.retentionPolicy).toEqual(expected);
});
