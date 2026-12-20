import { getAgentRuntimeState } from "~/server/modules/agents/helpers/runtime-state";
import { once } from "node:events";
import { AGENT_PROTOCOL_VERSION, createAgentMessage, parseControllerMessage } from "@zerobyte/contracts/agent-protocol";
import { Effect } from "effect";
import { afterEach, expect, test, vi } from "vitest";
import { config } from "~/server/core/config";
import { createTestSession } from "~/test/helpers/auth";
import { getAgentController } from "../agents-manager";
import { agentsService } from "../agents.service";
import { LOCAL_AGENT_ID } from "../constants";
import { REMOTE_AGENT_CONNECT_PATH } from "../helpers/auth";
import { deriveLocalAgentToken } from "../helpers/tokens";
import { startTestAgents } from "~/test/helpers/agent-lifecycle";

let app: Awaited<ReturnType<typeof startTestAgents>> | undefined;
const originalEnvironment = config.environment;
const originalPort = config.devAgentPort;

afterEach(async () => {
	try {
		await app?.release();
	} finally {
		app = undefined;
		config.environment = originalEnvironment;
		config.devAgentPort = originalPort;
		vi.restoreAllMocks();
	}
});

test("the controller can run without any built-in agent resources", async () => {
	const serve = vi.spyOn(Bun, "serve");
	const seed = vi.spyOn(agentsService, "ensureLocalAgent");

	app = await startTestAgents();

	expect(getAgentController()?.isRunning()).toBe(true);
	expect(serve).not.toHaveBeenCalled();
	expect(seed).not.toHaveBeenCalled();
});

test("a failed Vite listener releases the controller and permits a retry", async () => {
	const occupied = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
	config.environment = "development";
	config.devAgentPort = occupied.port;

	try {
		await expect(startTestAgents()).rejects.toThrow();
		expect(getAgentController()).toBeUndefined();
	} finally {
		occupied.stop(true);
	}

	app = await startTestAgents();
	expect(getAgentController()?.isRunning()).toBe(true);
});

test.skipIf(!Bun.which("restic"))(
	"starting a running local worker waits for its socket to reconnect",
	async () => {
		await agentsService.ensureLocalAgent();
		app = await startTestAgents();
		await app.startLocalAgent();
		const { controller } = getAgentRuntimeState();

		await Effect.runPromise(controller.disconnect(LOCAL_AGENT_ID));
		expect(controller.isReady(LOCAL_AGENT_ID)).toBe(false);

		await app.startLocalAgent();
		expect(controller.isReady(LOCAL_AGENT_ID)).toBe(true);
	},
	20_000,
);

test.skipIf(!Bun.which("restic"))(
	"a remote command survives built-in agent startup and shutdown on a separate listener",
	async () => {
		const { organizationId } = await createTestSession();
		const { agent, token: enrollment } = await agentsService.createRemoteAgent(organizationId, "Remote");
		const { token } = await agentsService.exchangeEnrollmentToken(enrollment);
		const reservation = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
		config.environment = "development";
		config.devAgentPort = reservation.port;
		reservation.stop(true);

		app = await startTestAgents();
		const { controller } = getAgentRuntimeState();
		expect(controller.isReady(LOCAL_AGENT_ID)).toBe(false);
		const address = `127.0.0.1:${config.devAgentPort}${REMOTE_AGENT_CONNECT_PATH}`;
		const localAttempt = await fetch(`http://${address}`, {
			headers: { authorization: `Bearer ${await deriveLocalAgentToken()}` },
		});
		expect(localAttempt.status).toBe(401);

		const Socket = globalThis.WebSocket as unknown as {
			new (url: string, options: Bun.WebSocketOptions): Bun.WebSocket;
		};
		const socket = new Socket(`ws://${address}`, { headers: { authorization: `Bearer ${token}` } });
		await once(socket, "open");
		socket.send(
			createAgentMessage("agent.ready", {
				agentId: agent.id,
				protocolVersion: AGENT_PROTOCOL_VERSION,
				hostname: "remote",
				platform: "linux",
				capabilities: { trustedRoots: [{ id: "data", label: "Data", canBackup: true }] },
			}),
		);
		expect(await Effect.runPromise(controller.waitForReady(agent.id, "2 seconds"))).toBe(true);

		const command = Promise.withResolvers<string>();
		socket.onmessage = ({ data }) => {
			const message = parseControllerMessage(String(data));
			if (message?.success && message.data.type === "filesystem.command") {
				command.resolve(message.data.payload.commandId);
			}
		};
		const result = Effect.runPromiseExit(
			controller.runFilesystemCommand(agent.id, organizationId, {
				name: "filesystem.statfs",
				source: { rootId: "data", relativePath: "" },
			}),
		);
		const commandId = await command.promise;

		await agentsService.ensureLocalAgent();
		await app.startLocalAgent();
		expect(controller.isReady(LOCAL_AGENT_ID)).toBe(true);
		await app.stopLocalAgent();
		expect(controller.isReady(LOCAL_AGENT_ID)).toBe(false);
		expect(controller.isReady(agent.id)).toBe(true);

		socket.send(
			createAgentMessage("filesystem.commandResult", {
				commandId,
				status: "success",
				command: { name: "filesystem.statfs", result: { free: 42 } },
			}),
		);
		expect(await result).toMatchObject({
			_tag: "Success",
			value: { status: "success", command: { result: { free: 42 } } },
		});
		const closed = once(socket, "close");
		await app?.release();
		expect((await closed)[0]).toMatchObject({ code: 1000, reason: "controller_shutdown" });
		expect(controller.isReady(agent.id)).toBe(false);
	},
	20_000,
);
