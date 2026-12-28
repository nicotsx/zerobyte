import { useBareDeployment } from "~/test/helpers/application-context";
import { agentManager } from "~/server/modules/agents/agents-manager";
import { getAgentRuntimeState } from "~/server/modules/agents/helpers/runtime-state";
import { startTestAgents } from "~/test/helpers/agent-lifecycle";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AGENT_PROTOCOL_VERSION } from "@zerobyte/contracts/agent-protocol";
import * as node from "@zerobyte/core/node";
import { Effect } from "effect";
import { beforeEach, afterEach, expect, onTestFinished, test, vi } from "vitest";
import { createControllerSession } from "../../../../../apps/agent/src/controller-session";
import * as sandbox from "../../../../../apps/agent/src/restic/restore-sandbox";
import { createTrustedRootRegistry } from "../../../../../apps/agent/src/trusted-roots";
import { createApp } from "~/server/app";
import { config } from "~/server/core/config";
import { agentsService } from "~/server/modules/agents/agents.service";
import { listenForRemoteAgents } from "~/server/modules/agents/remote/dev-listener";
import { taskStore } from "~/server/modules/tasks/tasks.store";
import { createTestSession } from "~/test/helpers/auth";
import { createTestBackupSchedule } from "~/test/helpers/backup";
import { createTestRepository } from "~/test/helpers/repository";
import { createTestVolume } from "~/test/helpers/volume";

useBareDeployment();

let agents: Awaited<ReturnType<typeof startTestAgents>>;
beforeEach(async () => {
	agents = await startTestAgents();
	return agents.release;
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

const connectAgent = async (organizationId: string, behindProxy = false) => {
	const { agent, token: enrollment } = await agentsService.createRemoteAgent(organizationId, "Recovery test");
	const { token } = await agentsService.exchangeEnrollmentToken(enrollment);

	const environment = config.environment;
	const trustProxy = config.trustProxy;
	config.trustProxy = behindProxy;
	config.environment = "development";
	vi.spyOn(config, "flags", "get").mockReturnValue({ ...config.flags, enableRemoteAgents: true });
	const { controller } = getAgentRuntimeState();
	const listener = listenForRemoteAgents(controller, 0);
	onTestFinished(async () => {
		config.environment = environment;
		config.trustProxy = trustProxy;
		await listener.stop();
	});
	const Socket = globalThis.WebSocket as unknown as {
		new (url: string, options: Bun.WebSocketOptions): Bun.WebSocket;
	};
	const socket = new Socket(listener.url, {
		headers: { authorization: `Bearer ${token}`, ...(behindProxy && { "x-forwarded-proto": "https" }) },
	});
	onTestFinished(() => socket.close());
	await once(socket, "open");
	return { agentId: agent.id, socket, controller };
};

const readyWithoutRestore = (protocolVersion: number) =>
	JSON.stringify({
		type: "agent.ready",
		payload: {
			agentId: "",
			protocolVersion,
			hostname: "backup-only",
			platform: "linux",
			capabilities: { restore: false, trustedRoots: [{ id: "data", label: "Data", canBackup: true }] },
		},
	});

test("rejects protocol 2 agents before dispatching commands", async () => {
	const { organizationId } = await createTestSession();
	const { socket } = await connectAgent(organizationId);
	const closed = once(socket, "close");
	socket.send(readyWithoutRestore(2));
	const [event] = await closed;
	expect(event).toMatchObject({ code: 1002, reason: "agent_too_old" });
});

test("a backup-only agent can answer filesystem requests without receiving restore commands", async () => {
	const { organizationId } = await createTestSession();
	const { agentId, socket, controller } = await connectAgent(organizationId);
	socket.send(readyWithoutRestore(AGENT_PROTOCOL_VERSION));
	expect(await Effect.runPromise(controller.waitForReady(agentId, "2 seconds"))).toBe(true);
	const received: string[] = [];
	socket.onmessage = ({ data }) => {
		const { type, payload } = JSON.parse(String(data));
		if (type === "heartbeat.ping") return;
		received.push(payload.command?.name ?? type);
		if (payload.command?.name === "filesystem.statfs") {
			socket.send(
				JSON.stringify({
					type: "filesystem.commandResult",
					payload: {
						commandId: payload.commandId,
						status: "success",
						command: { name: "filesystem.statfs", result: { free: 42 } },
					},
				}),
			);
		}
	};
	expect(
		await Effect.runPromise(
			controller.runFilesystemCommand(agentId, organizationId, {
				name: "filesystem.checkRestore",
				paths: ["/data"],
			}),
		),
	).toBeNull();
	expect(
		await Effect.runPromise(
			controller.sendRestore(agentId, {
				restoreId: "restore",
				organizationId,
				repositoryId: "repo",
				snapshotId: "snapshot",
				target: "/",
				options: { organizationId },
				repositoryConfig: { backend: "rest", url: "https://repository.example.test" },
				runtime: { password: "fixture" },
			}),
		),
	).toBe(false);
	const response = await Effect.runPromise(
		controller.runFilesystemCommand(agentId, organizationId, {
			name: "filesystem.statfs",
			source: { rootId: "data", relativePath: "" },
		}),
	);
	expect(response).toMatchObject({ status: "success", command: { result: { free: 42 } } });
	expect(received).toEqual(["filesystem.statfs"]);
});

const serveRepository = async (directory: string) => {
	const server = spawn("rclone", ["serve", "restic", directory, "--addr", "127.0.0.1:0", "--config", "/dev/null"]);
	onTestFinished(async () => {
		if (server.exitCode !== null) return;
		const exited = once(server, "exit");
		server.kill();
		await exited;
	});
	let log = "";
	server.stderr.on("data", (chunk) => {
		log += chunk;
	});
	return vi.waitUntil(() => log.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0], { timeout: 5000 });
};

const waitForTask = async (organizationId: string, taskId: string) => {
	const task = await vi.waitUntil(
		() => {
			const current = taskStore.findById({ organizationId, taskId });
			return current?.status === "running" || current?.status === "queued" ? undefined : current;
		},
		{ timeout: 20000 },
	);
	expect(task).toMatchObject({ status: "succeeded" });
	return task.result;
};

const bubblewrapCommand = process.env.AGENT_BUNDLED_BWRAP ?? "/usr/bin/bwrap";
const linux = process.platform === "linux";
const native = sandbox.getRestoreSandbox(bubblewrapCommand)?.kind === "bubblewrap";
const requireNative = process.env.REQUIRE_NATIVE_RESTORE === "1";
const available = Bun.which("restic") && Bun.which("rclone") && (native || process.platform === "darwin");

test.skipIf(!available && !requireNative).each(["built-in", "remote"])(
	`backs up and restores through a remote WebSocket agent with %s repository execution using ${linux ? "Bubblewrap" : "the container adapter"}`,
	async (execution) => {
		if (requireNative) {
			expect(native, "The Linux runner must support Bubblewrap with --bind-fd").toBe(true);
			expect(Bun.which("restic")).toBeTruthy();
			expect(Bun.which("rclone")).toBeTruthy();
		}
		if (!linux) vi.spyOn(sandbox, "getRestoreSandbox").mockReturnValue({ kind: "container" });
		const dir = await realpath(await mkdtemp(join(process.cwd(), "remote-restore-")));
		onTestFinished(() => rm(dir, { recursive: true, force: true }));
		const source = join(dir, "data");
		const file = join(source, "document.txt");
		const sibling = join(source, "other.txt");
		await mkdir(source);
		await chmod(source, 0o750);
		await writeFile(file, "snapshot contents");
		await writeFile(sibling, "other contents");
		const cache = join(dir, "cache");
		vi.stubEnv("RESTIC_CACHE_DIR", cache);
		if (execution === "built-in") {
			await agentsService.ensureLocalAgent();
			await agents.startLocalAgent();
		}

		const { headers, organizationId } = await createTestSession();
		const peer = execution === "remote" ? await connectAgent(organizationId, true) : undefined;
		const { agentId, socket, controller } = await connectAgent(organizationId, execution === "remote");
		const session = createControllerSession(socket, {
			bubblewrapCommand,
			resticCommand: "restic",
			trustedRoots: createTrustedRootRegistry({
				roots: [{ id: "data", label: "Data", path: source, allowBackup: true, allowRestore: true }],
			}),
		});
		onTestFinished(() => session.close());
		socket.onmessage = (event) => session.onMessage(event.data);
		session.onOpen();
		expect(await Effect.runPromise(controller.waitForReady(agentId, "5 seconds"))).toBe(true);

		const app = createApp();
		const url = await serveRepository(join(dir, "repository"));
		const createSharedRepository = async (peer: Awaited<ReturnType<typeof connectAgent>>) => {
			const dispatch = vi.spyOn(agentManager, "runResticCommand");
			const peerSession = createControllerSession(peer.socket, {
				resticCommand: "restic",
				trustedRoots: createTrustedRootRegistry(),
			});
			onTestFinished(() => peerSession.close());
			peer.socket.onmessage = (event) => peerSession.onMessage(event.data);
			peerSession.onOpen();
			expect(await Effect.runPromise(controller.waitForReady(peer.agentId, "5 seconds"))).toBe(true);
			expect(controller.isReady("local")).toBe(false);
			const response = await app.request("/api/v1/repositories", {
				method: "POST",
				headers: { ...headers, "Content-Type": "application/json" },
				body: JSON.stringify({
					name: "Network",
					allowedAgentIds: [peer.agentId, agentId],
					config: { backend: "rest", url },
				}),
			});
			const body = await response.json();
			expect(response.status, JSON.stringify(body)).toBe(201);
			expect(dispatch).toHaveBeenCalledWith(
				peer.agentId,
				expect.objectContaining({
					command: expect.objectContaining({ name: "restic.init" }),
				}),
			);
			peer.socket.close();
			await vi.waitFor(() => expect(controller.isReady(peer.agentId)).toBe(false));
			expect(controller.isReady(agentId)).toBe(true);
			return body.repository as { id: string; shortId: string };
		};

		const createBuiltinRepository = async () => {
			const password = crypto.randomUUID();
			const init = Bun.spawn(["restic", "--repo", `rest:${url}`, "init"], {
				env: { PATH: process.env.PATH, RESTIC_PASSWORD: password, RESTIC_CACHE_DIR: cache },
				stderr: "pipe",
			});
			expect(await init.exited, await new Response(init.stderr).text()).toBe(0);
			return createTestRepository({
				organizationId,
				type: "rest",
				allowedAgentIds: ["local", agentId],
				config: { backend: "rest", url, isExistingRepository: true, customPassword: password },
			});
		};
		const repository = peer ? await createSharedRepository(peer) : await createBuiltinRepository();
		const volume = await createTestVolume({
			organizationId,
			agentId,
			sourceKind: "filesystem",
			config: null,
			type: null,
			trustedRootId: "data",
			relativePath: "",
		});
		const schedule = await createTestBackupSchedule({
			organizationId,
			volumeId: volume.id,
			repositoryId: repository.id,
		});
		const backup = await app.request(`/api/v1/backups/${schedule.shortId}/run`, { method: "POST", headers });
		expect(backup.status).toBe(202);
		const result = await waitForTask(organizationId, (await backup.json()).taskId);
		if (result?.kind !== "backup" || !result.result?.snapshot_id) throw new Error("Expected a backup snapshot");

		const snapshotId = result.result.snapshot_id;
		const spawnRestore = vi.spyOn(node, "safeSpawn");
		const targetFolder = linux ? undefined : { rootId: "data", relativePath: "recovered" };
		const restore = async (include?: string[]) => {
			const response = await app.request(`/api/v1/repositories/${repository.shortId}/restore`, {
				method: "POST",
				headers: { ...headers, "Content-Type": "application/json" },
				body: JSON.stringify({ snapshotId, targetAgentId: agentId, targetFolder, include }),
			});
			expect(response.status).toBe(202);
			const restored = await waitForTask(organizationId, (await response.json()).restoreId);
			expect(restored?.kind === "restore" && restored.result.files_restored).toBeGreaterThan(0);
		};

		await rm(file);
		await rm(sibling);
		await chmod(source, 0o700);
		if (linux) {
			await restore([file]);
			expect(await readFile(file, "utf8")).toBe("snapshot contents");
			await expect(stat(sibling)).rejects.toMatchObject({ code: "ENOENT" });
			expect((await stat(source)).mode & 0o777).toBe(0o700);
		}

		await restore();
		const recovered = targetFolder ? join(source, targetFolder.relativePath) : source;
		expect(await readFile(join(recovered, "document.txt"), "utf8")).toBe("snapshot contents");
		expect(await readFile(join(recovered, "other.txt"), "utf8")).toBe("other contents");
		if (linux) expect((await stat(source)).mode & 0o777).toBe(0o750);

		const processOptions = spawnRestore.mock.calls.find(([options]) => options.args.includes("restore"))?.[0];
		expect(processOptions?.command).toBe(linux ? bubblewrapCommand : Bun.which("restic"));
		const secrets = processOptions?.env?._RUNTIME_SECRETS_DIR;
		expect(secrets).toBeTruthy();
		await expect(stat(secrets!)).rejects.toMatchObject({ code: "ENOENT" });
	},
	60000,
);
