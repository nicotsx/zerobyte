import { getAgentRuntimeState } from "~/server/modules/agents/helpers/runtime-state";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestRepository } from "~/test/helpers/repository";
import { withRepositoryRestic } from "../../repositories/repository-restic";
import { once } from "node:events";
import { AGENT_PROTOCOL_VERSION, createAgentMessage, parseControllerMessage } from "@zerobyte/contracts/agent-protocol";
import { Effect } from "effect";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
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

test.skipIf(process.platform === "win32")(
	"a disconnected built-in writer is stopped before its command returns and the supervisor replaces it",
	async () => {
		const directory = await mkdtemp(join(tmpdir(), "zerobyte-disconnect-"));
		onTestFinished(() => rm(directory, { recursive: true, force: true }));
		const executable = join(directory, "restic");
		const marker = join(directory, "pid");
		await writeFile(
			executable,
			`#!/bin/sh
if [ "$1" = version ]; then echo 'restic 0.18.0'; exit 0; fi
echo $$ > "$WRITER_PID_FILE"
exec sleep 60
`,
			{ mode: 0o755 },
		);
		vi.stubEnv("RESTIC_COMMAND", executable);
		vi.stubEnv("WRITER_PID_FILE", marker);
		onTestFinished(() => {
			vi.unstubAllEnvs();
		});

		await agentsService.ensureLocalAgent();
		app = await startTestAgents();
		await app.startLocalAgent();
		const { controller } = getAgentRuntimeState();
		const command = Effect.runPromise(
			controller.runResticCommand(LOCAL_AGENT_ID, {
				organizationId: "test",
				repositoryConfig: { backend: "local", path: directory },
				runtime: { password: "test" },
				command: { name: "restic.forget", tag: "daily", retentionPolicy: { keepDaily: 1 } },
			}),
		);
		const failed = expect(command).rejects.toThrow("session closed");
		const writer = await vi.waitUntil(
			async () => Number(await readFile(marker, "utf8").catch(() => "")) || undefined,
			{ timeout: 5000 },
		);
		await Effect.runPromise(controller.disconnect(LOCAL_AGENT_ID));
		await failed;
		expect(() => process.kill(writer, 0)).toThrow();
		expect(await Effect.runPromise(controller.waitForReady(LOCAL_AGENT_ID, "10 seconds"))).toBe(true);
	},
	30_000,
);

test.skipIf(!Bun.which("restic"))(
	"the built-in agent initializes repositories and mirrors snapshots with independent passwords",
	async () => {
		const directory = await mkdtemp(join(tmpdir(), "zerobyte-mirror-"));
		onTestFinished(() => rm(directory, { recursive: true, force: true }));
		vi.stubEnv("RESTIC_CACHE_DIR", join(directory, "cache"));
		onTestFinished(() => {
			vi.unstubAllEnvs();
		});
		const { organizationId } = await createTestSession();
		await agentsService.ensureLocalAgent();
		app = await startTestAgents();
		await app.startLocalAgent();

		const password = crypto.randomUUID();
		const path = join(directory, "source");
		const source = await createTestRepository({
			organizationId,
			config: { backend: "local", path, isExistingRepository: true, customPassword: password },
		});
		const destination = await createTestRepository({
			organizationId,
			config: { backend: "local", path: join(directory, "destination") },
		});
		await expect(Effect.runPromise(withRepositoryRestic(source, (ops) => ops.snapshots()))).rejects.toThrow(
			"Restic snapshots retrieval failed",
		);
		for (const repository of [source, destination]) {
			const result = await Effect.runPromise(withRepositoryRestic(repository, (ops) => ops.init()));
			expect(result).toEqual({ success: true, error: null });
		}
		const file = join(directory, "data.txt");
		await writeFile(file, "snapshot contents");
		const backup = Bun.spawn(["restic", "--repo", path, "backup", file], {
			env: { ...process.env, RESTIC_PASSWORD: password, RESTIC_CACHE_DIR: join(directory, "cache") },
			stderr: "pipe",
		});
		expect(await backup.exited, await new Response(backup.stderr).text()).toBe(0);

		const onMessage = vi.fn();
		await Effect.runPromise(withRepositoryRestic(source, (ops) => ops.copy(destination, { onMessage })));
		expect(onMessage).toHaveBeenCalled();
		const snapshots = await Effect.runPromise(withRepositoryRestic(destination, (ops) => ops.snapshots()));
		expect(snapshots).toHaveLength(1);
	},
	60_000,
);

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
