import { beforeEach, afterEach, expect, test, vi } from "vitest";
import { listAgentsOptions, listRepositoriesQueryKey } from "~/client/api-client/@tanstack/react-query.gen";
import type { ListAgentsResponse } from "~/client/api-client/types.gen";
import { HttpResponse, http, server } from "~/test/msw/server";
import { act, cleanup, fireEvent, render, screen, userEvent, waitFor } from "~/test/test-utils";
import { DeploymentInstructions } from "../../components/machine-setup-forms";
import { MachineSetupPage } from "../machine-setup";

vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	Link: (await import("~/test/helpers/router-link")).MockLink,
}));

type Agent = ListAgentsResponse[number];

const agentsOptions = listAgentsOptions({ query: { expectedOrganizationId: "org-one" } });

const emptyCapabilities: Agent["capabilities"] = {
	hostname: null,
	platform: null,
	agentVersion: null,
	resticVersion: null,
	connectionSecurity: null,
	trustedRoots: [],
};

const createAgent = (overrides: Partial<Agent> = {}): Agent => ({
	id: "agent-remote",
	organizationId: "org-one",
	name: "Archive node",
	kind: "remote",
	status: "offline",
	capabilities: emptyCapabilities,
	update: { protocolVersion: null, availability: "none", delivery: null, targetTag: null, request: null },
	lastSeenAt: null,
	lastReadyAt: null,
	createdAt: 1,
	updatedAt: 1,
	revokedAt: null,
	credentialVersion: 1,
	...overrides,
});

const localAgent = createAgent({
	id: "local",
	organizationId: null,
	name: "Zerobyte server",
	kind: "local",
	status: "online",
});

const controllerUrl = "wss://canonical.example.test/api/v1/agents/connect";

const getCachedMutationData = (queryClient: ReturnType<typeof render>["queryClient"]) => {
	return queryClient
		.getMutationCache()
		.getAll()
		.map((mutation) => mutation.state.data);
};

beforeEach(() => {
	server.use(http.get("/api/v1/repositories", () => HttpResponse.json([])));
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

const credential = (agent = createAgent(), expiresAt = Date.now() + 900_000) => ({
	agent,
	controllerUrl,
	token: "one-time-token",
	expiresAt,
});

const startNewMachine = async () => {
	await userEvent.type(screen.getByRole("textbox", { name: "Machine name" }), "  Archive node  ");
	await waitFor(() => expect(screen.getByRole("button", { name: "Continue" }).hasAttribute("disabled")).toBe(false));
	await userEvent.click(screen.getByRole("button", { name: "Continue" }));
	await screen.findByRole("textbox", { name: "Connection command" });
};

const refreshAgents = async (queryClient: ReturnType<typeof render>["queryClient"]) => {
	await act(async () => {
		await queryClient.refetchQueries(agentsOptions);
	});
};

test("creates a named machine and lets both deployment methods use the same single-use code", async () => {
	let calls = 0;
	let submittedName = "";
	server.use(
		http.get("/api/v1/agents", () => HttpResponse.json(calls ? [localAgent, createAgent()] : [localAgent])),
		http.post("/api/v1/agents", async ({ request }) => {
			calls++;
			submittedName = ((await request.json()) as { name: string }).name;
			return HttpResponse.json(credential(), { status: 201 });
		}),
	);
	const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
	const { queryClient, unmount } = render(<MachineSetupPage organizationId="org-one" />);
	await startNewMachine();

	expect(submittedName).toBe("Archive node");
	expect(screen.getByText(/Waiting for Archive node/)).toBeTruthy();
	expect(screen.getByRole("tab", { name: /Linux installer/ }).getAttribute("aria-selected")).toBe("true");
	const command = screen.getByRole("textbox", { name: "Connection command" }) as HTMLTextAreaElement;
	expect(command.value).toContain("--prompt-code");
	expect(command.value).not.toContain("one-time-token");
	expect((screen.getByRole("textbox", { name: "Connection code" }) as HTMLTextAreaElement).value).toBe(
		"one-time-token",
	);
	expect(command.value).toContain("https://zerobyte.app/install.sh");
	expect(screen.getByText("Paste the connection code when prompted")).toBeTruthy();
	expect(screen.getByRole("link", { name: "setup guide" })).toBeTruthy();
	await userEvent.click(screen.getByRole("button", { name: "Copy connection command" }));
	expect(await screen.findByText("Connection command copied.")).toBeTruthy();

	await userEvent.click(screen.getByRole("tab", { name: /Docker/ }));
	const compose = screen.getByRole("textbox", { name: "Docker Compose configuration" }) as HTMLTextAreaElement;
	expect(compose.value).toContain('ZEROBYTE_CONTROLLER_URL: "https://canonical.example.test"');
	expect(compose.value).toContain('ZEROBYTE_AGENT_ENROLLMENT_CODE: "one-time-token"');
	expect(screen.getByText(/Save this as/)).toBeTruthy();
	expect(screen.queryByText(/glibc and systemd/)).toBeNull();
	await userEvent.click(screen.getByRole("button", { name: "Copy docker compose configuration" }));
	expect(copy).toHaveBeenCalledWith(compose.value);
	expect(await screen.findByText("Docker Compose configuration copied.")).toBeTruthy();
	expect(calls).toBe(1);
	unmount();
	await waitFor(() => expect(JSON.stringify(getCachedMutationData(queryClient))).not.toContain("one-time-token"));
});

test.each(["archive\u0000node", "archive\u202enode"])("rejects invisible characters in machine names: %j", (name) => {
	server.use(http.get("/api/v1/agents", () => HttpResponse.json([localAgent])));
	render(<MachineSetupPage organizationId="org-one" />);
	const input = screen.getByRole("textbox", { name: "Machine name" });
	fireEvent.change(input, { target: { value: name } });
	expect(input.getAttribute("aria-invalid")).toBe("true");
	expect(screen.getByRole("alert").textContent).toMatch(/without invisible control or formatting characters/);
	expect(screen.getByRole("button", { name: "Continue" }).hasAttribute("disabled")).toBe(true);
});

test("waits for the newly enrolled credential to be ready before showing success and clears the code", async () => {
	let agent = createAgent({ status: "online", credentialVersion: 5 });
	let rotations = 0;
	server.use(
		http.get("/api/v1/agents", () => HttpResponse.json([localAgent, agent])),
		http.post("/api/v1/agents/agent-remote/token/rotate", () => {
			rotations++;
			return HttpResponse.json(credential(createAgent({ credentialVersion: 6 })));
		}),
	);
	const { queryClient } = render(<MachineSetupPage organizationId="org-one" agentId="agent-remote" />);
	expect(await screen.findByText(/This disconnects the machine until you finish setup/)).toBeTruthy();
	expect(screen.queryByRole("textbox", { name: "Machine name" })).toBeNull();
	expect(rotations).toBe(0);
	await userEvent.click(screen.getByRole("button", { name: /Get new connection code/ }));
	await screen.findByRole("textbox", { name: "Connection command" });
	expect(screen.queryByText(/is connected/)).toBeNull();

	for (const status of ["offline", "connecting", "degraded"] as const) {
		agent = createAgent({ status, credentialVersion: 7 });
		await refreshAgents(queryClient);
		expect(screen.queryByText(/is connected/)).toBeNull();
	}
	expect(await screen.findByText(/Couldn’t finish connecting/)).toBeTruthy();

	agent = createAgent({
		status: "online",
		credentialVersion: 7,
		capabilities: {
			hostname: "archive-host",
			platform: "linux",
			agentVersion: "v1.0.0-beta.2",
			resticVersion: "0.18.0",
			connectionSecurity: "secure",
			trustedRoots: [{ id: "files-1", label: "Files", canBackup: true }],
		},
	});
	await refreshAgents(queryClient);
	expect(await screen.findByRole("heading", { name: "Archive node is connected" })).toBeTruthy();
	expect(screen.getByText(/archive-host/)).toBeTruthy();
	expect(screen.getByText("v1.0.0-beta.2")).toBeTruthy();
	expect(screen.getByRole("list", { name: "Allowed locations" }).textContent).toContain("Files");
	expect(screen.getByRole("link", { name: "Create a Source" }).getAttribute("href")).toBe("/volumes/create");
	expect(screen.queryByRole("textbox", { name: "Connection command" })).toBeNull();
	expect(JSON.stringify(getCachedMutationData(queryClient))).not.toContain("one-time-token");
	expect(screen.getByRole("link", { name: "Done" }).getAttribute("href")).toBe("/settings/organization/machines");
});

test("stops showing a connected machine once a successful refresh no longer lists it", async () => {
	const connectedAgent = createAgent({
		status: "online",
		credentialVersion: 2,
		lastSeenAt: 42,
		capabilities: {
			...emptyCapabilities,
			trustedRoots: [
				{ id: "files-1", label: "Files", canBackup: true },
				{ id: "media-1", label: "Media", canBackup: false },
			],
		},
	});
	let agents = [localAgent, createAgent()];
	let refreshFails = false;
	server.use(
		http.get("/api/v1/agents", () =>
			refreshFails ? HttpResponse.json({ message: "Unavailable" }, { status: 503 }) : HttpResponse.json(agents),
		),
		http.post("/api/v1/agents/agent-remote/token/rotate", () => HttpResponse.json(credential())),
	);
	const { queryClient } = render(<MachineSetupPage organizationId="org-one" agentId="agent-remote" />);
	await userEvent.click(await screen.findByRole("button", { name: /Get new connection code/ }));
	await screen.findByRole("textbox", { name: "Connection command" });

	agents = [localAgent, connectedAgent];
	await refreshAgents(queryClient);
	expect(await screen.findByRole("heading", { name: "Archive node is connected" })).toBeTruthy();
	expect(screen.getByText(/Locked folders can be browsed but not backed up/)).toBeTruthy();

	refreshFails = true;
	await refreshAgents(queryClient);
	expect(screen.getByRole("heading", { name: "Archive node is connected" })).toBeTruthy();

	refreshFails = false;
	agents = [localAgent];
	await refreshAgents(queryClient);
	expect(await screen.findByRole("heading", { name: "Archive node was removed" })).toBeTruthy();
	expect(screen.getByText("Machine unavailable")).toBeTruthy();
	expect(screen.queryByRole("link", { name: "Create a Source" })).toBeNull();
});

test("hides instructions for an expired code and replaces it in place", async () => {
	const agent = createAgent();
	let calls = 0;
	server.use(
		http.get("/api/v1/agents", () => HttpResponse.json([agent])),
		http.post("/api/v1/agents/agent-remote/token/rotate", () => {
			calls++;
			return HttpResponse.json(credential(agent, calls === 1 ? Date.now() + 100 : Date.now() + 900000));
		}),
	);
	render(<MachineSetupPage organizationId="org-one" agentId={agent.id} />);
	expect(await screen.findByText("Archive node hasn’t connected yet")).toBeTruthy();
	expect(screen.queryByText(/This disconnects the machine/)).toBeNull();
	await userEvent.click(screen.getByRole("button", { name: /Get new connection code/ }));
	await screen.findByRole("textbox", { name: "Connection command" });
	expect(await screen.findByText("Connection code expired", {}, { timeout: 2500 })).toBeTruthy();
	expect(screen.queryByRole("textbox", { name: "Connection command" })).toBeNull();
	expect(calls).toBe(1);
	await userEvent.click(screen.getByRole("button", { name: "Get a new code" }));
	expect(await screen.findByRole("textbox", { name: "Connection command" })).toBeTruthy();
	expect(screen.queryByText("Connection code expired")).toBeNull();
	expect(calls).toBe(2);
});

test.each(["revoked", "replaced", "deleted"])("does not report success when enrollment is %s", async (change) => {
	let agent: Agent | null = createAgent();
	server.use(
		http.get("/api/v1/agents", () => HttpResponse.json(agent ? [agent] : [])),
		http.post("/api/v1/agents/agent-remote/token/rotate", () => HttpResponse.json(credential())),
	);
	const { queryClient } = render(<MachineSetupPage organizationId="org-one" agentId="agent-remote" />);
	await userEvent.click(await screen.findByRole("button", { name: /Get new connection code/ }));
	await screen.findByRole("textbox", { name: "Connection command" });
	agent =
		change === "deleted"
			? null
			: createAgent({
					status: "online",
					credentialVersion: change === "replaced" ? 3 : 2,
					revokedAt: change === "revoked" ? 100 : null,
				});
	await refreshAgents(queryClient);
	expect(await screen.findByText("Connection code no longer valid")).toBeTruthy();
	expect(screen.queryByText(/is connected/)).toBeNull();
	expect(screen.queryByRole("textbox", { name: "Connection command" })).toBeNull();
	if (change === "deleted") {
		expect(screen.queryByRole("button", { name: "Reconnect machine" })).toBeNull();
		return;
	}

	await userEvent.click(screen.getByRole("button", { name: "Reconnect machine" }));
	expect(screen.getByRole("button", { name: /Get new connection code/ })).toBeTruthy();
});

test("a failed status check offers retry and cannot declare success from cached state", async () => {
	let fail = false;
	server.use(
		http.get("/api/v1/agents", () =>
			fail ? new HttpResponse(null, { status: 503 }) : HttpResponse.json([createAgent()]),
		),
		http.post("/api/v1/agents/agent-remote/token/rotate", () => HttpResponse.json(credential())),
	);
	const { queryClient } = render(<MachineSetupPage organizationId="org-one" agentId="agent-remote" />);
	await userEvent.click(await screen.findByRole("button", { name: /Get new connection code/ }));
	await screen.findByRole("textbox", { name: "Connection command" });
	fail = true;
	await refreshAgents(queryClient);
	expect(await screen.findByText("Could not check the connection")).toBeTruthy();
	expect(screen.queryByText(/is connected/)).toBeNull();
	fail = false;
	await userEvent.click(screen.getByRole("button", { name: "Retry connection check" }));
	await waitFor(() => expect(screen.queryByText("Could not check the connection")).toBeNull());
});

test("a missing machine cannot issue a new code", async () => {
	server.use(http.get("/api/v1/agents", () => HttpResponse.json([localAgent])));
	render(<MachineSetupPage organizationId="org-one" agentId="missing" />);
	expect(await screen.findByText("Machine unavailable")).toBeTruthy();
	expect(screen.queryByRole("button", { name: /Get new connection code/ })).toBeNull();
});

test.each(["create", "rotate"])("reports a failed %s without advancing", async (action) => {
	server.use(
		http.get("/api/v1/agents", () => HttpResponse.json([createAgent()])),
		http.post(
			action === "create" ? "/api/v1/agents" : "/api/v1/agents/agent-remote/token/rotate",
			() => new HttpResponse(null, { status: 503 }),
		),
	);
	render(<MachineSetupPage organizationId="org-one" agentId={action === "rotate" ? "agent-remote" : undefined} />);
	if (action === "create") {
		await userEvent.type(screen.getByRole("textbox", { name: "Machine name" }), "Archive node");
		await waitFor(() =>
			expect(screen.getByRole("button", { name: "Continue" }).hasAttribute("disabled")).toBe(false),
		);
		await userEvent.click(screen.getByRole("button", { name: "Continue" }));
	} else {
		await userEvent.click(await screen.findByRole("button", { name: /Get new connection code/ }));
	}
	expect(await screen.findByText(/Could not get/)).toBeTruthy();
	expect(screen.queryByRole("textbox", { name: "Connection command" })).toBeNull();
});

test.each(["ws://controller.test/api/v1/agents/connect", "http://controller.test"])(
	"warns about unencrypted enrollment for %s",
	(controllerUrl) => {
		render(<DeploymentInstructions credential={{ ...credential(), controllerUrl }} />);
		expect(screen.getByRole("alert").textContent).toContain("ZEROBYTE_AGENT_ALLOW_INSECURE_HTTP=true");
		expect((screen.getByRole("textbox", { name: "Connection command" }) as HTMLTextAreaElement).value).toContain(
			"--allow-insecure",
		);
	},
);

test("clipboard rejection selects the complete command for manual copying", async () => {
	vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("Clipboard denied"));
	render(<DeploymentInstructions credential={credential()} />);
	await userEvent.click(screen.getByRole("button", { name: "Copy connection command" }));
	expect(await screen.findByText(/Could not copy. The text is selected/)).toBeTruthy();
	const command = screen.getByRole("textbox", { name: "Connection command" }) as HTMLTextAreaElement;
	expect(document.activeElement).toBe(command);
	expect(command.selectionStart).toBe(0);
	expect(command.selectionEnd).toBe(command.value.length);
});

test.each([true, false])(
	"preselects only editable network repositories and submits the selection (keep one: %s)",
	async (keepOne) => {
		let submitted: unknown;
		server.use(
			http.get("/api/v1/agents", () => HttpResponse.json(submitted ? [localAgent, createAgent()] : [localAgent])),
			http.get("/api/v1/repositories", () =>
				HttpResponse.json([
					{ id: "a", name: "Offsite", type: "s3" },
					{ id: "b", name: "Archive", type: "rest" },
					{ id: "c", name: "Disk", type: "local" },
					{ id: "d", name: "Drive", type: "rclone" },
					{ id: "e", name: "Managed", type: "s3", provisioningId: "managed" },
				]),
			),
			http.post("/api/v1/agents", async ({ request }) => {
				submitted = await request.json();
				return HttpResponse.json(credential(), { status: 201 });
			}),
		);
		render(<MachineSetupPage organizationId="org-one" />);
		const first = await screen.findByRole("checkbox", { name: /Offsite/, checked: true });
		const second = screen.getByRole("checkbox", { name: /Archive/, checked: true });
		expect(screen.getAllByRole("checkbox")).toHaveLength(2);
		await userEvent.click(second);
		if (!keepOne) await userEvent.click(first);
		await startNewMachine();
		expect(submitted).toEqual({ name: "Archive node", repositoryIds: keepOne ? ["a"] : [] });
	},
);

test("enrollment submits only visible selections after repositories refresh", async () => {
	let submitted: unknown;
	const archive = { id: "b", name: "Archive", type: "rest" };
	server.use(
		http.get("/api/v1/agents", () => HttpResponse.json(submitted ? [localAgent, createAgent()] : [localAgent])),
		http.get("/api/v1/repositories", () => HttpResponse.json([{ id: "a", name: "Offsite", type: "s3" }, archive])),
		http.post("/api/v1/agents", async ({ request }) => {
			submitted = await request.json();
			return HttpResponse.json(credential(), { status: 201 });
		}),
	);
	const { queryClient } = render(<MachineSetupPage organizationId="org-one" />);
	await userEvent.click(await screen.findByRole("checkbox", { name: /Archive/, checked: true }));
	queryClient.setQueryData(listRepositoriesQueryKey(), [archive, { id: "c", name: "New", type: "rest" }]);
	await screen.findByRole("checkbox", { name: /New/, checked: false });
	expect(screen.queryByRole("checkbox", { name: /Offsite/ })).toBeNull();
	await startNewMachine();
	expect(submitted).toEqual({ name: "Archive node", repositoryIds: [] });
});
