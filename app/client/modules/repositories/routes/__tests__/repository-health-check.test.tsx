import { QueryClient } from "@tanstack/react-query";
import { fromPartial } from "@total-typescript/shoehorn";
import { Route as editRoute } from "~/routes/(dashboard)/repositories/$repositoryId/edit";
import { getRepositoryQueryKey, listSourceMachinesQueryKey } from "~/client/api-client/@tanstack/react-query.gen";
import { afterEach, expect, test, vi } from "vitest";
import { HttpResponse, http, server } from "~/test/msw/server";
import { cleanup, render, screen, userEvent } from "~/test/test-utils";
import { STORED_SECRET } from "~/lib/stored-secret";

const navigateMock = vi.fn(async () => {});

const testState = vi.hoisted(() => ({ remoteAgents: false }));

vi.mock("@tanstack/react-router", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tanstack/react-router")>();

	return {
		...actual,
		useNavigate: (() => navigateMock) as typeof actual.useNavigate,
	};
});

vi.mock("@tanstack/react-start", () => ({
	useServerFn: () => async () => ({ REPOSITORY_BASE: "/repositories" }),
}));

vi.mock("~/server/lib/functions/server-constants", () => ({
	getServerConstants: vi.fn(),
}));

vi.mock("~/client/hooks/use-permissions", () => ({
	usePermissions: () => ({
		can: (permission: string) => permission === "agents.manage" && testState.remoteAgents,
		hasRuntimeFeature: (feature: string) => feature === "remoteAgents" && testState.remoteAgents,
	}),
}));

vi.mock("~/client/hooks/use-system-info", () => ({
	useSystemInfo: () => ({
		capabilities: {
			repositoryBackends: ["local", "s3", "rest"],
		},
	}),
}));

import { CreateRepositoryPage } from "../create-repository";
import { EditRepositoryPage } from "../edit-repository";

const repository = {
	id: "repository-1",
	shortId: "repo-1",
	agentId: "local",
	allowedAgentIds: ["local"],
	agentName: null,
	provisioningId: null,
	name: "Repository 1",
	type: "local",
	config: { backend: "local", path: "/repositories" },
	compressionMode: "auto",
	status: "healthy",
	lastChecked: null,
	lastError: null,
	doctorResult: null,
	autoCheckEnabled: false,
	createdAt: 0,
	updatedAt: 0,
};

const selectBackend = async (backend: string) => {
	await userEvent.click(screen.getByRole("combobox", { name: "Backend" }));
	await userEvent.click(await screen.findByRole("option", { name: backend }));
};

afterEach(() => {
	navigateMock.mockClear();
	testState.remoteAgents = false;
	cleanup();
});

const online = { status: "online", lastSeenAt: null, revokedAt: null, trustedRoots: [] };

test("shows no access controls without other machines", async () => {
	testState.remoteAgents = true;
	server.use(http.get("/api/v1/volumes/source-machines", () => HttpResponse.json([])));
	const { queryClient } = render(<CreateRepositoryPage />, { withSuspense: true });
	await screen.findByLabelText("Name");
	await selectBackend("S3");
	await expect.poll(() => queryClient.getQueryData(listSourceMachinesQueryKey())).toEqual([]);
	expect(screen.queryByText("Repository access")).toBeNull();
	await selectBackend("Local");
	expect(screen.queryByRole("combobox", { name: "Machine" })).toBeNull();
});

test("waits for the machine list before creating a shared repository", async () => {
	testState.remoteAgents = true;
	let body: unknown;
	const machines = Promise.withResolvers<void>();
	server.use(
		http.get("/api/v1/volumes/source-machines", async () => {
			await machines.promise;
			return HttpResponse.json([{ ...online, id: "nas", name: "NAS" }]);
		}),
		http.post("/api/v1/repositories", async ({ request }) => {
			body = await request.json();
			return HttpResponse.json({ repository }, { status: 201 });
		}),
	);
	render(<CreateRepositoryPage />, { withSuspense: true });
	try {
		await userEvent.type(await screen.findByLabelText("Name"), "Offsite");
		await selectBackend("S3");
		await userEvent.type(screen.getByLabelText("Endpoint"), "s3.example.com");
		await userEvent.type(screen.getByLabelText("Bucket"), "backups");
		await userEvent.type(screen.getByLabelText("Access Key ID"), "access");
		await userEvent.type(screen.getByLabelText("Secret Access Key"), "secret");
		await userEvent.click(screen.getByRole("button", { name: "Create repository" }));
		expect(screen.getByText("Loading repository access…")).toBeDefined();
		expect(body).toBeUndefined();
	} finally {
		machines.resolve();
	}
	await screen.findByText("Repository access");
	await userEvent.click(screen.getByRole("button", { name: "Create repository" }));
	await expect.poll(() => body).toMatchObject({ allowedAgentIds: ["local", "nas"] });
});

test("failed machine lookup offers a retry without changing the backend", async () => {
	testState.remoteAgents = true;
	server.use(http.get("/api/v1/volumes/source-machines", () => new HttpResponse(null, { status: 500 })));
	render(<CreateRepositoryPage />, { withSuspense: true });
	await screen.findByLabelText("Name");
	await selectBackend("S3");
	await screen.findByText("Could not load repository access.");
	server.use(
		http.get("/api/v1/volumes/source-machines", () => HttpResponse.json([{ ...online, id: "nas", name: "NAS" }])),
	);
	await userEvent.click(screen.getByRole("button", { name: "Retry" }));
	await screen.findByText("Repository access");
});

test("preselects enrolled machines and preserves explicit access across backend changes", async () => {
	testState.remoteAgents = true;
	let body: unknown;
	server.use(
		http.get("/api/v1/volumes/source-machines", () =>
			HttpResponse.json([
				{ ...online, id: "nas", name: "NAS" },
				{ ...online, id: "vps", name: "VPS", status: "offline" },
				{ ...online, id: "old", name: "Old", revokedAt: 100 },
				{ ...online, id: "pending", name: "Pending", pendingEnrollment: true },
			]),
		),
		http.post("/api/v1/repositories", async ({ request }) => {
			body = await request.json();
			return HttpResponse.json({ repository }, { status: 201 });
		}),
	);
	render(<CreateRepositoryPage />, { withSuspense: true });
	await userEvent.type(await screen.findByLabelText("Name"), "Offsite");
	await selectBackend("S3");
	const local = await screen.findByRole("checkbox", { name: "This server", checked: true });
	expect(screen.getByRole("checkbox", { name: /NAS/, checked: true })).toBeTruthy();
	expect(screen.queryByText("Old")).toBeNull();
	expect(screen.queryByText("Pending")).toBeNull();
	await userEvent.click(local);
	await userEvent.click(screen.getByRole("checkbox", { name: /VPS/, checked: true }));

	await selectBackend("REST Server");
	expect(screen.getByRole("checkbox", { name: "This server", checked: false })).toBeTruthy();
	expect(screen.getByRole("checkbox", { name: /VPS/, checked: false })).toBeTruthy();
	await selectBackend("Local");
	await selectBackend("S3");

	await userEvent.type(screen.getByLabelText("Endpoint"), "s3.example.com");
	await userEvent.type(screen.getByLabelText("Bucket"), "backups");
	await userEvent.type(screen.getByLabelText("Access Key ID"), "access");
	await userEvent.type(screen.getByLabelText("Secret Access Key"), "secret");
	await userEvent.click(screen.getByRole("button", { name: "Create repository" }));
	await expect.poll(() => body).toMatchObject({ allowedAgentIds: ["nas"], config: { backend: "s3" } });
	expect(body).not.toHaveProperty("config.allowedAgentIds");
});

test.each([{ pendingEnrollment: true }, { revokedAt: 100 }])(
	"a selected machine stays visible after a status change to %j",
	async (change) => {
		testState.remoteAgents = true;
		const nas = { ...online, id: "nas", name: "NAS" };
		const config = { backend: "rest", url: "https://backup.example.com" };
		server.use(
			http.get("/api/v1/repositories/repo-1", () => HttpResponse.json({ ...repository, type: "rest", config })),
			http.get("/api/v1/volumes/source-machines", () => HttpResponse.json([nas])),
		);
		const { queryClient } = render(<EditRepositoryPage repositoryId="repo-1" />, { withSuspense: true });
		await userEvent.click(await screen.findByRole("checkbox", { name: /NAS/, checked: false }));
		await userEvent.click(screen.getByRole("checkbox", { name: "This server", checked: true }));
		queryClient.setQueryData(listSourceMachinesQueryKey(), [{ ...nas, ...change, name: "Updated NAS" }]);
		await userEvent.click(await screen.findByRole("checkbox", { name: /Updated NAS/, checked: true }));
		expect(screen.queryByText("Updated NAS")).toBeNull();
		await userEvent.click(screen.getByRole("checkbox", { name: "This server", checked: false }));
		expect(screen.queryByText("Repository access")).toBeNull();
	},
);

test("the editor loads the latest revision even when the repository is cached", async () => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
	const repositoryId = repository.shortId;
	const key = getRepositoryQueryKey({ path: { shortId: repositoryId } });
	queryClient.setQueryData(key, repository);
	server.use(http.get("/api/v1/repositories/repo-1", () => HttpResponse.json({ ...repository, updatedAt: 42 })));

	const loader = editRoute.options.loader;
	if (typeof loader !== "function") throw new Error("Missing repository editor loader");
	await loader(fromPartial({ params: { repositoryId }, context: { queryClient } }));
	expect(queryClient.getQueryData(key)).toMatchObject({ updatedAt: 42 });
	queryClient.clear();
});

test("new agents start unchecked on edit and changing access requires confirmation", async () => {
	testState.remoteAgents = true;
	const config = {
		backend: "s3",
		endpoint: "s3.example.com",
		bucket: "backups",
		accessKeyId: STORED_SECRET,
		secretAccessKey: STORED_SECRET,
	};
	let submittedBody: unknown;
	server.use(
		http.get("/api/v1/repositories/repo-1", () => HttpResponse.json({ ...repository, type: "s3", config })),
		http.get("/api/v1/volumes/source-machines", () =>
			HttpResponse.json([
				{ ...online, id: "nas", name: "NAS" },
				{ ...online, id: "other", name: "Other" },
			]),
		),
		http.patch("/api/v1/repositories/repo-1", async ({ request }) => {
			submittedBody = await request.json();
			return HttpResponse.json({ ...repository, config });
		}),
	);
	render(<EditRepositoryPage repositoryId="repo-1" />, { withSuspense: true });
	const nas = await screen.findByRole("checkbox", { name: /NAS/, checked: false });
	expect(screen.getByRole("checkbox", { name: "This server", checked: true })).toBeTruthy();
	await userEvent.click(nas);
	await userEvent.type(screen.getByLabelText("Bucket"), "-new");
	await userEvent.click(screen.getAllByRole("button", { name: "Replace" })[0]);
	await userEvent.type(screen.getByLabelText("Access Key ID"), "new-access");
	await userEvent.click(screen.getByRole("button", { name: "Replace" }));
	await userEvent.type(screen.getByLabelText("Secret Access Key"), "new-secret");
	await userEvent.click(screen.getByRole("button", { name: "Save Changes" }));
	expect(submittedBody).toBeUndefined();
	expect(await screen.findByText(/Newly authorized machines.*new location/)).toBeTruthy();
	await userEvent.click(await screen.findByRole("button", { name: "Save anyway" }));
	await expect
		.poll(() => submittedBody)
		.toMatchObject({
			allowedAgentIds: ["local", "nas"],
			expectedAgentIds: ["local"],
			expectedUpdatedAt: repository.updatedAt,
			config: { ...config, bucket: "backups-new", accessKeyId: "new-access", secretAccessKey: "new-secret" },
		});
});

test("saves repository edits while preserving stored credentials", async () => {
	const config = {
		backend: "s3",
		endpoint: "s3.example.com",
		bucket: "backups",
		accessKeyId: STORED_SECRET,
		secretAccessKey: STORED_SECRET,
	};
	let submittedBody: Record<string, unknown> | undefined;
	server.use(
		http.get("/api/v1/repositories/repo-1", () => HttpResponse.json({ ...repository, type: "s3", config })),
		http.patch("/api/v1/repositories/repo-1", async ({ request }) => {
			submittedBody = (await request.json()) as Record<string, unknown>;
			return HttpResponse.json({ ...repository, config });
		}),
	);

	render(<EditRepositoryPage repositoryId="repo-1" />, { withSuspense: true });
	expect(await screen.findByLabelText("Access Key ID")).toHaveProperty("value", "Stored credential");
	expect(screen.getByLabelText("Secret Access Key")).toHaveProperty("value", "Stored credential");
	expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
	await userEvent.clear(screen.getByLabelText("Name"));
	await userEvent.type(screen.getByLabelText("Name"), "Renamed repository");
	await userEvent.click(screen.getByRole("button", { name: "Save Changes" }));
	await expect
		.poll(() => submittedBody)
		.toMatchObject({
			name: "Renamed repository",
			config,
			expectedUpdatedAt: repository.updatedAt,
			expectedAgentIds: ["local"],
		});
});

test("clears an optional stored credential through repository form validation", async () => {
	const config = { backend: "rest", url: "https://backup.example.com", username: "backup", password: STORED_SECRET };
	let submittedBody: Record<string, unknown> | undefined;
	server.use(
		http.get("/api/v1/repositories/repo-1", () => HttpResponse.json({ ...repository, type: "rest", config })),
		http.patch("/api/v1/repositories/repo-1", async ({ request }) => {
			submittedBody = (await request.json()) as Record<string, unknown>;
			return HttpResponse.json({ ...repository, config });
		}),
	);

	render(<EditRepositoryPage repositoryId="repo-1" />, { withSuspense: true });
	await screen.findByLabelText("Password (Optional)");
	await userEvent.click(screen.getByRole("button", { name: "Clear" }));
	await userEvent.click(screen.getByRole("button", { name: "Clear credential" }));
	expect(submittedBody).toBeUndefined();
	await userEvent.click(screen.getByRole("button", { name: "Save Changes" }));
	await expect.poll(() => submittedBody).toMatchObject({ config: { ...config, password: "" } });
});

test("creates repositories with scheduled health checks enabled by default and preserves the choice across backend changes", async () => {
	let submittedBody: Record<string, unknown> | undefined;

	server.use(
		http.post("/api/v1/repositories", async ({ request }) => {
			submittedBody = (await request.json()) as Record<string, unknown>;

			return HttpResponse.json(
				{
					repository: { id: "repository-1", shortId: "repo-1", name: "Repository 1" },
					message: "Repository created",
				},
				{ status: 201 },
			);
		}),
	);

	render(<CreateRepositoryPage />, { withSuspense: true });

	const healthCheckCheckbox = await screen.findByRole("checkbox", {
		name: "Enable scheduled repository health checks",
	});
	expect(healthCheckCheckbox.getAttribute("data-state")).toBe("checked");

	await userEvent.click(healthCheckCheckbox);
	await selectBackend("Local");
	await selectBackend("S3");
	expect(healthCheckCheckbox.getAttribute("data-state")).toBe("unchecked");

	await userEvent.click(healthCheckCheckbox);
	await selectBackend("Local");
	await userEvent.type(screen.getByLabelText("Name"), "Repository 1");
	await userEvent.click(screen.getByRole("button", { name: "Create repository" }));

	await expect.poll(() => submittedBody).toBeDefined();
	expect(submittedBody).toMatchObject({ autoCheckEnabled: true });
	const submittedConfig = submittedBody?.config as Record<string, unknown>;
	expect("autoCheckEnabled" in submittedConfig).toBe(false);
});

test.each(["nas", "local"])(
	"keeps repository settings and submits only the selected machine's directory (%s)",
	async (target) => {
		testState.remoteAgents = true;
		let submittedBody: Record<string, unknown> | undefined;

		server.use(
			http.get("/api/v1/volumes/source-machines", () =>
				HttpResponse.json([
					{
						id: "nas",
						name: "NAS",
						status: "online",
						lastSeenAt: null,
						revokedAt: null,
						trustedRoots: [
							{ id: "photos", label: "Photos", canBackup: true, canStoreRepository: false },
							{ id: "disk", label: "Backup disk", canBackup: false, canStoreRepository: true },
						],
					},
				]),
			),
			http.post("/api/v1/repositories", async ({ request }) => {
				submittedBody = (await request.json()) as Record<string, unknown>;

				return HttpResponse.json(
					{
						repository: { id: "repository-1", shortId: "repo-1", name: "Repository 1" },
						message: "Repository created",
					},
					{ status: 201 },
				);
			}),
		);

		render(<CreateRepositoryPage />, { withSuspense: true });
		await userEvent.type(await screen.findByLabelText("Name"), "Repository 1");
		await selectBackend("Local");
		await userEvent.click(await screen.findByRole("combobox", { name: "Machine" }));
		await userEvent.click(await screen.findByRole("option", { name: "NAS · Online" }));
		await userEvent.click(await screen.findByRole("button", { name: "Choose directory" }));
		expect(screen.queryByText("Photos")).toBeNull();
		await userEvent.click(screen.getByText("Backup disk"));
		expect(screen.getByText("/{unique-id}")).toBeTruthy();
		if (target === "local") {
			await userEvent.click(await screen.findByRole("combobox", { name: "Machine" }));
			await userEvent.click(await screen.findByRole("option", { name: "This server" }));
			expect(screen.queryByText("Backup disk")).toBeNull();
		}
		expect(screen.getByLabelText("Name")).toHaveProperty("value", "Repository 1");
		await userEvent.click(screen.getByRole("button", { name: "Create repository" }));

		await expect.poll(() => submittedBody).toBeDefined();
		expect(submittedBody).toMatchObject({ agentId: target, name: "Repository 1" });
		expect(submittedBody?.config).toEqual(
			target === "nas"
				? { backend: "local", trustedRootId: "disk", path: "." }
				: { backend: "local", path: "/repositories" },
		);
	},
);

test("explains how to allow repositories when the machine has no such location", async () => {
	testState.remoteAgents = true;

	server.use(
		http.get("/api/v1/volumes/source-machines", () =>
			HttpResponse.json([
				{
					id: "nas",
					name: "NAS",
					status: "online",
					lastSeenAt: null,
					revokedAt: null,
					trustedRoots: [{ id: "photos", label: "Photos", canBackup: true, canStoreRepository: false }],
				},
			]),
		),
	);

	render(<CreateRepositoryPage />, { withSuspense: true });

	await screen.findByLabelText("Name");
	await selectBackend("Local");
	await userEvent.click(await screen.findByRole("combobox", { name: "Machine" }));
	await userEvent.click(await screen.findByRole("option", { name: "NAS · Online" }));

	expect(await screen.findByText(/No location on NAS allows repositories/)).toBeTruthy();
	expect(screen.queryByRole("button", { name: "Choose directory" })).toBeNull();
});

test("local storage defaults to this server when remote agents are disabled", async () => {
	render(<CreateRepositoryPage />, { withSuspense: true });

	await screen.findByLabelText("Name");
	await selectBackend("Local");

	expect(await screen.findByText("Directory path")).toBeTruthy();
	expect(screen.queryByRole("combobox", { name: "Machine" })).toBeNull();
	expect(screen.queryByRole("button", { name: "Choose directory" })).toBeNull();
});

test("initializes and updates scheduled health checks without adding it to repository config", async () => {
	let submittedBody: Record<string, unknown> | undefined;

	server.use(
		http.get("/api/v1/repositories/:shortId", () => HttpResponse.json(repository)),
		http.patch("/api/v1/repositories/:shortId", async ({ request }) => {
			submittedBody = (await request.json()) as Record<string, unknown>;

			return HttpResponse.json({ ...repository, ...submittedBody });
		}),
	);

	render(<EditRepositoryPage repositoryId="repo-1" />, { withSuspense: true });

	const healthCheckCheckbox = await screen.findByRole("checkbox", {
		name: "Enable scheduled repository health checks",
	});
	expect(healthCheckCheckbox.getAttribute("data-state")).toBe("unchecked");
	expect(screen.getByText("/repositories")).toBeTruthy();
	expect(screen.queryByText("/{unique-id}")).toBeNull();
	expect(screen.getByText("The exact path to your existing repository.")).toBeTruthy();

	await userEvent.click(healthCheckCheckbox);
	await userEvent.click(screen.getByRole("button", { name: "Save Changes" }));

	await expect.poll(() => submittedBody).toBeDefined();
	expect(submittedBody).toMatchObject({ autoCheckEnabled: true });
	const submittedConfig = submittedBody?.config as Record<string, unknown>;
	expect("autoCheckEnabled" in submittedConfig).toBe(false);
});
