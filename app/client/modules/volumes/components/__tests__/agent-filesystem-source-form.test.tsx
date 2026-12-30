import { afterEach, expect, test, vi } from "vitest";
import type { SourceMachine } from "@zerobyte/contracts/volumes";
import { HttpResponse, http, server } from "~/test/msw/server";
import { cleanup, render, screen, userEvent, waitFor } from "~/test/test-utils";
import { MachineDirectoryBrowser } from "../machine-directory-browser";
import { AgentFilesystemSourceForm } from "../agent-filesystem-source-form";

vi.mock("@tanstack/react-router", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tanstack/react-router")>();
	return { ...actual, Link: ({ children }: { children: React.ReactNode }) => <a href="/">{children}</a> };
});

const machine: SourceMachine = {
	id: "archive",
	name: "Archive",
	status: "online",
	lastSeenAt: 1,
	revokedAt: null,
	trustedRoots: [{ id: "photos", label: "Photos", canBackup: true }],
};

const serveMachines = (machines: SourceMachine[]) => {
	server.use(
		http.get("/api/v1/volumes/source-machines", () => HttpResponse.json(machines)),
		http.get("/api/v1/volumes/filesystem/browse", () => HttpResponse.json({ path: "", directories: [] })),
	);
};

const renderForm = (props: Partial<React.ComponentProps<typeof AgentFilesystemSourceForm>> = {}) => {
	const onSubmit = vi.fn();
	render(
		<>
			<AgentFilesystemSourceForm formId="source" onSubmit={onSubmit} {...props} />
			<button type="submit" form="source">
				Save
			</button>
		</>,
	);
	return onSubmit;
};

const chooseMachine = async () => {
	await userEvent.click(await screen.findByLabelText("Machine"));
	await userEvent.click(screen.getByRole("option", { name: "Archive · Online" }));
};

afterEach(cleanup);

test("explains symlinks without browsing or selecting them as source directories", async () => {
	const paths: (string | null)[] = [];
	server.use(
		http.get("/api/v1/volumes/filesystem/browse", ({ request }) => {
			paths.push(new URL(request.url).searchParams.get("path"));
			return HttpResponse.json({
				path: "",
				directories: [{ name: "appdata", path: "appdata", type: "directory", isSymlink: true }],
			});
		}),
	);
	const onChange = vi.fn();
	render(
		<MachineDirectoryBrowser agentId={machine.id} roots={machine.trustedRoots} value={null} onChange={onChange} />,
	);

	await userEvent.click(screen.getByRole("button", { name: "Choose directory" }));
	await userEvent.click(screen.getByTitle("Expand Photos"));
	const link = await screen.findByText("appdata");
	await userEvent.hover(link);
	await userEvent.click(link);
	expect(screen.queryByTitle("Expand appdata")).toBeNull();
	expect(screen.queryByRole("checkbox")).toBeNull();
	expect(onChange).not.toHaveBeenCalled();

	await userEvent.hover(screen.getByRole("button", { name: "About symlink appdata" }));
	expect((await screen.findByRole("tooltip")).textContent).toContain("Select the target folder directly");
	expect(paths).toEqual([""]);
});

test("refreshes allowed locations while the directory picker is open", async () => {
	const browser = (roots: SourceMachine["trustedRoots"]) => (
		<MachineDirectoryBrowser agentId={machine.id} roots={roots} value={null} onChange={vi.fn()} />
	);
	const { rerender } = render(browser(machine.trustedRoots));
	await userEvent.click(screen.getByRole("button", { name: "Choose directory" }));
	expect(screen.getByText("Photos")).toBeTruthy();
	rerender(browser([{ id: "music", label: "Music", canBackup: true }]));
	expect(screen.queryByText("Photos")).toBeNull();
	expect(screen.getByText("Music")).toBeTruthy();
});

test("creates a source for an entire allowed location", async () => {
	serveMachines([machine]);
	const onSubmit = renderForm();

	await userEvent.type(screen.getByLabelText("Name"), "Family archive");
	await chooseMachine();
	await userEvent.click(screen.getByRole("button", { name: "Choose directory" }));
	await userEvent.click(screen.getByText("Photos"));
	expect(screen.getByText("Entire Photos")).toBeTruthy();

	await userEvent.click(screen.getByText("Save"));

	await waitFor(() =>
		expect(onSubmit.mock.calls[0]?.[0]).toEqual({
			name: "Family archive",
			agentId: "archive",
			trustedRootId: "photos",
			relativePath: "",
		}),
	);
});

test("creates a source for a directory inside one of several allowed locations", async () => {
	const browsed: string[] = [];
	server.use(
		http.get("/api/v1/volumes/source-machines", () =>
			HttpResponse.json([
				{
					...machine,
					trustedRoots: [
						{ id: "photos", label: "Photos", canBackup: true },
						{ id: "music", label: "Music", canBackup: true },
						{ id: "repos", label: "Repositories only", canBackup: false, canStoreRepository: true },
					],
				},
			]),
		),
		http.get("/api/v1/volumes/filesystem/browse", ({ request }) => {
			const query = new URL(request.url).searchParams;
			browsed.push(`${query.get("agentId")}:${query.get("rootId")}:${query.get("path")}`);
			return HttpResponse.json({
				path: "",
				directories: [{ name: "albums", path: "albums", type: "directory" }],
			});
		}),
	);
	const onSubmit = renderForm();

	await userEvent.type(screen.getByLabelText("Name"), "Albums");
	await chooseMachine();
	await userEvent.click(screen.getByRole("button", { name: "Choose directory" }));
	expect(screen.getByText("Music")).toBeTruthy();
	expect(screen.queryByText("Repositories only")).toBeNull();
	await userEvent.click(screen.getByTitle("Expand Photos"));
	await userEvent.click(await screen.findByText("albums"));
	expect(screen.getByText("Photos/albums")).toBeTruthy();

	await userEvent.click(screen.getByText("Save"));

	await waitFor(() =>
		expect(onSubmit.mock.calls[0]?.[0]).toEqual({
			name: "Albums",
			agentId: "archive",
			trustedRootId: "photos",
			relativePath: "albums",
		}),
	);
	expect(browsed[0]).toBe("archive:photos:");
});

test("requires an explicit directory choice", async () => {
	serveMachines([machine]);
	const onSubmit = renderForm();

	await userEvent.type(screen.getByLabelText("Name"), "Family archive");
	await chooseMachine();
	await userEvent.click(screen.getByText("Save"));

	expect(await screen.findByText("Choose a directory")).toBeTruthy();
	expect(onSubmit).not.toHaveBeenCalled();
});

test("unavailable machines cannot be chosen", async () => {
	serveMachines([{ ...machine, status: "offline" }]);
	renderForm();

	await userEvent.click(await screen.findByLabelText("Machine"));

	expect(screen.getByRole("option", { name: "Archive · Offline" }).getAttribute("aria-disabled")).toBe("true");
});

test("a machine without shared folders shows the agent setup command", async () => {
	serveMachines([{ ...machine, trustedRoots: [] }]);
	renderForm();

	await userEvent.click(await screen.findByLabelText("Machine"));
	await userEvent.click(screen.getByRole("option", { name: "Archive · Online" }));

	expect(screen.getByText("sudo zerobyte-agent folders add")).toBeTruthy();
});

test("renames a source without relocating it while machines cannot be loaded", async () => {
	server.use(http.get("/api/v1/volumes/source-machines", () => HttpResponse.json({}, { status: 503 })));
	const onSubmit = renderForm({
		initialValues: { name: "Photos", agentId: "archive", trustedRootId: "photos", relativePath: "albums" },
	});

	expect(await screen.findByText("Machines could not be loaded.")).toBeTruthy();
	await userEvent.clear(screen.getByLabelText("Name"));
	await userEvent.type(screen.getByLabelText("Name"), "Archive photos");
	await userEvent.click(screen.getByText("Save"));

	await waitFor(() =>
		expect(onSubmit.mock.calls[0]?.[0]).toEqual({
			name: "Archive photos",
			agentId: "archive",
			trustedRootId: "photos",
			relativePath: "albums",
		}),
	);
});
