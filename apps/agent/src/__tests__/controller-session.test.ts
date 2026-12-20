import { builtinAgent, remoteAgent } from "../environment";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import * as node from "@zerobyte/core/node";
import waitForExpect from "wait-for-expect";
import { fromPartial } from "@total-typescript/shoehorn";
import { createControllerMessage, parseAgentMessage } from "@zerobyte/contracts/agent-protocol";
import * as resticServer from "@zerobyte/core/restic/server";
import { CONTROLLER_SILENCE_TIMEOUT_MS, createControllerSession } from "../controller-session";
import * as sandbox from "../restic/restore-sandbox";
import { createUpdateJobs } from "../update-jobs";
import { createBuiltinRootRegistry, createTrustedRootRegistry } from "../trusted-roots";
import { createRunPayload } from "../commands/__tests__/backup-run.harness";

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

test("excludes the saved machine credential from backups without environment configuration", async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "zerobyte-agent-credentials-"));
	const configPath = path.join(directory, "agent.json");
	const trustedRoots = createTrustedRootRegistry({
		roots: [{ id: "data", label: "Data", path: directory, allowBackup: true }],
	});
	const restic = vi
		.spyOn(resticServer, "createRestic")
		.mockReturnValue(
			fromPartial({ backup: () => Effect.succeed({ exitCode: 0, result: null, warningDetails: null }) }),
		);
	const session = createControllerSession(fromPartial({ send: vi.fn() }), {
		trustedRoots,
		excludedPaths: [configPath],
	});

	try {
		await fs.writeFile(configPath, JSON.stringify({ token: "machine-credential" }));
		session.onOpen();
		session.onMessage(
			createControllerMessage("backup.run", createRunPayload({ source: { rootId: "data", relativePath: "" } })),
		);

		await waitForExpect(() => {
			expect(restic).toHaveBeenCalledWith(
				expect.objectContaining({ defaultExcludes: expect.arrayContaining([configPath]) }),
			);
		});
	} finally {
		session.close();
		await fs.rm(directory, { recursive: true, force: true });
	}
});

test("emits backup.failed when a backup command hits a restic error", async () => {
	vi.spyOn(resticServer, "createRestic").mockReturnValue(
		fromPartial({
			backup: () => Effect.fail("source path missing"),
		}),
	);

	const outboundMessages: string[] = [];
	const registry = createBuiltinRootRegistry();
	const session = createControllerSession(
		fromPartial({
			send: (message: string) => {
				outboundMessages.push(message);
			},
		}),
		{ trustedRoots: registry, configure: builtinAgent.configure },
	);

	try {
		session.onOpen();
		session.onMessage(
			createControllerMessage("backup.run", {
				jobId: "job-1",
				scheduleId: "schedule-1",
				organizationId: "org-1",
				source: { rootId: "local-filesystem", relativePath: "tmp" },
				repositoryConfig: {
					backend: "local",
					path: "/tmp/test-repository",
				},
				options: {
					oneFileSystem: false,
					excludePatterns: null,
					excludeIfPresent: null,
					includePaths: null,
					includePatterns: null,
					customResticParams: null,
					compressionMode: "auto",
				},
				runtime: {
					password: "password",
				},
				webhooks: { pre: null, post: null },
				webhookAllowedOrigins: [],
				webhookTimeoutMs: 60_000,
			}),
		);

		await waitForExpect(() => {
			const failedMessage = outboundMessages
				.map((message) => parseAgentMessage(message))
				.find((message) => message?.success && message.data.type === "backup.failed");

			expect(failedMessage?.success).toBe(true);
			if (!failedMessage || !failedMessage.success || failedMessage.data.type !== "backup.failed") {
				return;
			}

			expect(failedMessage.data.payload).toEqual({
				jobId: "job-1",
				scheduleId: "schedule-1",
				error: "Backup failed. Check the agent logs for details.",
				errorDetails: "Backup failed. Check the agent logs for details.",
			});
		});
	} finally {
		session.close();
	}
});

test("rejects a duplicate job ID even without an update coordinator", async () => {
	const backup = vi.fn(() => Effect.never);
	vi.spyOn(resticServer, "createRestic").mockReturnValue(fromPartial({ backup }));
	const messages: string[] = [];
	const session = createControllerSession(fromPartial({ send: (wire: string) => messages.push(wire) }), {
		trustedRoots: createBuiltinRootRegistry(),
		configure: builtinAgent.configure,
	});
	try {
		const message = createControllerMessage("backup.run", createRunPayload({ jobId: "duplicate" }));
		session.onMessage(message);
		session.onMessage(message);
		await vi.waitFor(() => {
			expect(backup).toHaveBeenCalledOnce();
			expect(messages.map((wire) => parseAgentMessage(wire)?.data)).toContainEqual(
				expect.objectContaining({
					type: "backup.failed",
					payload: expect.objectContaining({ jobId: "duplicate", error: "This job is already running" }),
				}),
			);
		});
	} finally {
		session.close();
	}
});

test("an invalid completion reports job failure without aborting another backup", async () => {
	let runningSignal: AbortSignal | undefined;
	const backup = vi.fn<ReturnType<typeof resticServer.createRestic>["backup"]>();

	backup
		.mockImplementationOnce((_config, _source, options) => {
			runningSignal = options.signal;
			return Effect.never;
		})
		.mockReturnValueOnce(Effect.succeed({ exitCode: Number.NaN, result: null, warningDetails: null }));

	vi.spyOn(resticServer, "createRestic").mockReturnValue(fromPartial({ backup }));

	const close = vi.fn();
	const outboundMessages: string[] = [];
	const session = createControllerSession(
		fromPartial({ send: (message: string) => outboundMessages.push(message), close }),
		{ trustedRoots: createBuiltinRootRegistry(), configure: builtinAgent.configure },
	);

	try {
		session.onOpen();
		session.onMessage(createControllerMessage("backup.run", createRunPayload({ jobId: "running-job" })));
		await vi.waitFor(() => expect(backup).toHaveBeenCalledOnce());

		session.onMessage(createControllerMessage("backup.run", createRunPayload({ jobId: "invalid-job" })));

		await vi.waitFor(() => {
			expect(outboundMessages.map((message) => JSON.parse(message))).toContainEqual(
				expect.objectContaining({
					type: "backup.failed",
					payload: expect.objectContaining({ jobId: "invalid-job" }),
				}),
			);
		});

		session.onMessage(createControllerMessage("heartbeat.ping", { sentAt: 456 }));

		await vi.waitFor(() => {
			expect(outboundMessages.map((message) => JSON.parse(message))).toContainEqual({
				type: "heartbeat.pong",
				payload: { sentAt: 456 },
			});
		});

		expect(runningSignal?.aborted).toBe(false);
		expect(close).not.toHaveBeenCalled();
	} finally {
		session.close();
	}
});

test("terminates the websocket when an outbound send throws", async () => {
	const terminate = vi.fn();
	const session = createControllerSession(
		fromPartial({
			send: () => {
				throw new Error("socket write failed");
			},
			terminate,
		}),
		{ trustedRoots: createTrustedRootRegistry() },
	);

	try {
		session.onOpen();

		await waitForExpect(() => {
			expect(terminate).toHaveBeenCalledOnce();
		});
	} finally {
		session.close();
	}
});

test("continues processing inbound messages after a filesystem command fails", async () => {
	const trustedRootPath = await fs.mkdtemp(path.join(os.tmpdir(), "zerobyte-agent-root-"));
	const roots = [{ id: "data", label: "Data", path: trustedRootPath, allowBackup: true }];
	const registry = createTrustedRootRegistry({ roots });
	const outboundMessages: string[] = [];
	const session = createControllerSession(
		fromPartial({
			send: (message: string) => {
				outboundMessages.push(message);
			},
		}),
		{ trustedRoots: registry, configure: remoteAgent.configure },
	);

	try {
		session.onMessage(
			createControllerMessage("filesystem.command", {
				commandId: "command-1",
				command: {
					name: "filesystem.browse",
					source: { rootId: "data", relativePath: "does-not-exist" },
				},
			}),
		);
		session.onMessage(
			createControllerMessage("filesystem.command", {
				commandId: "command-2",
				command: {
					name: "filesystem.statfs",
					source: { rootId: "data", relativePath: "does-not-exist" },
				},
			}),
		);
		session.onMessage(
			createControllerMessage("filesystem.command", {
				commandId: "command-3",
				command: {
					name: "filesystem.listFiles",
					source: { rootId: "data", relativePath: "does-not-exist" },
					offset: 0,
					limit: 10,
				},
			}),
		);
		session.onMessage(createControllerMessage("heartbeat.ping", { sentAt: 123 }));

		await waitForExpect(() => {
			const parsedMessages = outboundMessages.map((message) => parseAgentMessage(message));
			const volumeResults = parsedMessages.filter(
				(message) => message?.success && message.data.type === "filesystem.commandResult",
			);
			const heartbeatPong = parsedMessages.find(
				(message) => message?.success && message.data.type === "heartbeat.pong",
			);

			expect(volumeResults).toHaveLength(3);

			const volumeResult = volumeResults.find(
				(message) =>
					message?.success &&
					message.data.type === "filesystem.commandResult" &&
					message.data.payload.commandId === "command-1",
			);

			expect(volumeResult?.success).toBe(true);
			if (!volumeResult || !volumeResult.success || volumeResult.data.type !== "filesystem.commandResult") {
				return;
			}

			expect(volumeResult.data.payload).toEqual({
				commandId: "command-1",
				status: "error",
				error: "Trusted source path cannot be resolved",
			});
			expect(JSON.stringify(volumeResult.data.payload)).not.toContain(trustedRootPath);
			expect(JSON.stringify(volumeResults)).not.toContain(trustedRootPath);
			expect(heartbeatPong?.success).toBe(true);
			if (!heartbeatPong || !heartbeatPong.success || heartbeatPong.data.type !== "heartbeat.pong") {
				return;
			}

			expect(heartbeatPong.data.payload).toEqual({ sentAt: 123 });
		});
	} finally {
		session.close();
		await fs.rm(trustedRootPath, { recursive: true, force: true });
	}
});

test.each([true, false])(
	"handles a legacy protocol 2 restore and the next heartbeat (builtinLocal=%s)",
	async (builtinLocal) => {
		const restore = vi.fn(() =>
			Effect.succeed({ message_type: "summary" as const, files_restored: 1, files_skipped: 0 }),
		);
		vi.spyOn(resticServer, "createRestic").mockReturnValue(fromPartial({ restore }));
		const messages: string[] = [];
		const session = createControllerSession(fromPartial({ send: (wire: string) => messages.push(wire) }), {
			trustedRoots: (builtinLocal ? createBuiltinRootRegistry : createTrustedRootRegistry)({}),
			configure: (builtinLocal ? builtinAgent : remoteAgent).configure,
		});
		onTestFinished(() => session.close());

		session.onMessage(
			JSON.stringify({
				type: "restore.run",
				payload: {
					restoreId: "legacy",
					organizationId: "org-1",
					repositoryId: "repository-1",
					snapshotId: "snapshot-1",
					target: "/private/restore-target",
					repositoryConfig: { backend: "local", path: "/private/repository" },
					runtime: { password: "password" },
					options: { organizationId: "org-1" },
				},
			}),
		);
		session.onMessage(createControllerMessage("heartbeat.ping", { sentAt: 456 }));

		await vi.waitFor(() => {
			const types = messages.map((wire) => parseAgentMessage(wire)?.data?.type);
			expect(types).toContain(builtinLocal ? "restore.completed" : "restore.failed");
			expect(types).toContain("heartbeat.pong");
		});
		expect(restore).toHaveBeenCalledTimes(builtinLocal ? 1 : 0);
		expect(messages.join("")).not.toContain("/private");
	},
);

test.each(["completed", "failed", "cancelled", "retried"] as const)(
	"keeps remote restore credentials private and removes each workspace when %s",
	async (outcome) => {
		const root = await fs.mkdtemp(path.join(process.cwd(), "restore-credentials-"));
		onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
		vi.spyOn(sandbox, "getRestoreSandbox").mockReturnValue({ kind: "container" });
		const messages: string[] = [];
		const session = createControllerSession(fromPartial({ send: (wire: string) => messages.push(wire) }), {
			resticCommand: process.execPath,
			trustedRoots: createTrustedRootRegistry({
				roots: [{ id: "data", label: "Data", path: root, allowBackup: false, allowRestore: true }],
			}),
		});
		onTestFinished(() => session.close());
		const password = "fixture-repository-password";
		const credentialsJson = JSON.stringify({ key: "fixture-cloud-credential" });
		const logs = (["debug", "info", "warn", "error"] as const).map((level) =>
			vi.spyOn(node.logger, level).mockImplementation(() => {}),
		);

		const finish = Promise.withResolvers<node.SpawnResult>();
		const spawn = vi.spyOn(node, "safeSpawn").mockImplementation(({ signal }) => {
			signal?.addEventListener("abort", () => finish.reject(new Error("Cancelled")), { once: true });
			return finish.promise;
		});
		const failure = { exitCode: 12, error: password, stderr: credentialsJson, summary: "" };
		if (outcome === "retried") {
			spawn.mockResolvedValueOnce({ ...failure, exitCode: 11 }).mockResolvedValueOnce(failure);
		}
		session.onMessage(
			createControllerMessage("restore.run", {
				restoreId: "job",
				organizationId: "org",
				repositoryId: "repo",
				snapshotId: "snapshot",
				targetRootId: "data",
				target: "recovery",
				runtime: { password },
				options: { organizationId: "org" },
				repositoryConfig: { backend: "gcs", bucket: "test", projectId: "project", credentialsJson },
			}),
		);
		await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(outcome === "retried" ? 3 : 1));
		const calls = spawn.mock.calls.map(([params]) => params);
		const env = calls.at(-1)!.env!;
		expect((await fs.stat(env._RUNTIME_SECRETS_DIR!)).mode & 0o777).toBe(0o700);
		expect(await fs.readFile(env.RESTIC_PASSWORD_FILE!, "utf8")).toBe(password);
		expect(await fs.readFile(env.GOOGLE_APPLICATION_CREDENTIALS!, "utf8")).toBe(credentialsJson);
		expect((await fs.stat(env.TMPDIR!)).isDirectory()).toBe(true);
		if (outcome === "cancelled") {
			session.onMessage(createControllerMessage("restore.cancel", { restoreId: "job" }));
		} else if (outcome === "failed") {
			finish.resolve(failure);
		} else {
			finish.resolve({
				exitCode: 0,
				error: "",
				summary: JSON.stringify({ message_type: "summary", files_restored: 1, extra: password }),
			});
		}
		const terminal = outcome === "retried" ? "completed" : outcome;
		await vi.waitFor(() => expect(parseAgentMessage(messages.at(-1)!)?.data?.type).toBe(`restore.${terminal}`));
		if (outcome === "failed") expect(messages.at(-1)).toContain("Wrong repository password");
		if (outcome === "retried") expect(calls[1]?.args).toContain("unlock");
		const workspaces = new Set(calls.map((call) => call.env!._RUNTIME_SECRETS_DIR!));
		expect(workspaces.size).toBe(calls.length);
		for (const dir of workspaces) await expect(fs.stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
		const output = JSON.stringify([calls.map((call) => call.args), messages, logs.map((log) => log.mock.calls)]);
		expect(output).not.toContain(password);
		expect(output).not.toContain("fixture-cloud-credential");
	},
);

test.each([
	[false, undefined, false, "bubblewrap", false],
	[false, false, false, "container", false],
	[false, true, false, "bubblewrap", false],
	[false, false, true, "bubblewrap", true],
	[false, true, true, "container", true],
	[false, true, true, undefined, false],
	[true, false, false, undefined, true],
] as const)(
	"advertises capabilities from its configured roots, builtinLocal=%s, allowBackup=%s, allowRestore=%s, sandbox=%s",
	async (builtinLocal, allowBackup, allowRestore, supported, restore) => {
		vi.spyOn(sandbox, "getRestoreSandbox").mockReturnValue(
			supported
				? { kind: supported, command: "/fixture/bwrap" }
				: { kind: "unavailable", issue: "namespaces", detail: "/private/probe" },
		);
		const roots =
			allowBackup === undefined
				? []
				: [{ id: "data", label: "Data", path: os.tmpdir(), allowBackup, allowRestore }];
		const trustedRoots = (builtinLocal ? createBuiltinRootRegistry : createTrustedRootRegistry)({ roots });
		const messages: string[] = [];
		const session = createControllerSession(fromPartial({ send: (message: string) => messages.push(message) }), {
			trustedRoots,
			configure: (builtinLocal ? builtinAgent : remoteAgent).configure,
			resticVersion: "0.18.1",
		});

		try {
			session.onOpen();
			await vi.waitFor(() => expect(messages).toHaveLength(1));
			const ready = parseAgentMessage(messages[0]!);
			if (!ready?.success || ready.data.type !== "agent.ready") throw new Error("Expected agent.ready");

			expect(ready.data.payload.capabilities).toEqual({
				...(!builtinLocal && { networkRepositories: true, repositoryMirror: true }),
				agentVersion: process.env.ZEROBYTE_AGENT_VERSION ?? "dev",
				resticVersion: "0.18.1",
				restore,
				...(!builtinLocal && allowRestore && !supported && { restoreSandboxIssue: "namespaces" }),
				...(!builtinLocal && restore && { restoreSandbox: supported, checkRestore: true }),
				trustedRoots: [...trustedRoots.values()].map((root) => root.descriptor),
			});
			expect(ready.data.payload.capabilities.trustedRoots).toHaveLength(
				Number(builtinLocal) + Number(allowBackup !== undefined),
			);
			expect(JSON.stringify(ready.data.payload.capabilities)).not.toContain(os.tmpdir());
		} finally {
			session.close();
		}
	},
);

test.each([
	["timer stall", 60_000],
	["clock jump", 60_000],
	["clock jump", -60_000],
] as const)("session diagnostics distinguish a %s of %i ms and stop with the session", async (cause, jumpMs) => {
	vi.useFakeTimers({
		toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
	});
	const startedAt = Date.now();
	const warn = vi.spyOn(node.logger, "warn").mockImplementation(() => {});
	const info = vi.spyOn(node.logger, "info").mockImplementation(() => {});

	if (cause === "timer stall") {
		vi.spyOn(performance, "now").mockImplementation(() => Date.now() - startedAt);
	}

	const session = createControllerSession(fromPartial({ send: vi.fn(), bufferedAmount: 17 }), {
		trustedRoots: createTrustedRootRegistry(),
	});

	try {
		session.onMessage(createControllerMessage("heartbeat.ping", { sentAt: 123 }));
		await vi.advanceTimersByTimeAsync(0);

		vi.setSystemTime(Date.now() + jumpMs);
		await vi.advanceTimersByTimeAsync(5_000);

		expect(warn).toHaveBeenCalledWith("Agent session timer delayed or clock changed", expect.any(String));

		const delayed = JSON.parse(String(warn.mock.calls[0]?.[1]));

		expect(delayed).toMatchObject({
			timerDelayMs: cause === "timer stall" ? 60_000 : 0,
			lastClockDriftMs: cause === "clock jump" ? jumpMs : 0,
		});

		session.close();

		expect(info).toHaveBeenCalledWith("Agent session closed", expect.any(String));

		const closed = JSON.parse(String(info.mock.calls[0]?.[1]));

		expect(closed).toMatchObject({
			connectionId: expect.any(String),
			pid: process.pid,
			lastPingToken: 123,
			lastPongToken: 123,
			pingsProcessed: 1,
			pongsSent: 1,
			inboundQueuedMessages: 0,
			outboundQueuedMessages: 0,
			transportBufferedBytes: 17,
			activeJobs: 0,
		});

		await vi.advanceTimersByTimeAsync(30_000);

		expect(warn).toHaveBeenCalledOnce();
		expect(info).toHaveBeenCalledOnce();
	} finally {
		session.close();
	}
});

test("gives a newly opened socket a full silence window after a slow upgrade", async () => {
	vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
	const terminate = vi.fn();
	const session = createControllerSession(fromPartial({ send: vi.fn(), terminate }), {
		trustedRoots: createTrustedRootRegistry(),
	});

	try {
		await vi.advanceTimersByTimeAsync(CONTROLLER_SILENCE_TIMEOUT_MS - 5_000);
		session.onOpen();
		await vi.advanceTimersByTimeAsync(CONTROLLER_SILENCE_TIMEOUT_MS - 1);

		expect(terminate).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1);

		expect(terminate).toHaveBeenCalledOnce();
	} finally {
		session.close();
	}
});

test("gives the socket time to deliver pending heartbeats after an event loop stall", async () => {
	vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
	const now = performance.now.bind(performance);
	let stalledMs = 0;
	vi.spyOn(performance, "now").mockImplementation(() => now() + stalledMs);
	const terminate = vi.fn();
	const session = createControllerSession(fromPartial({ send: vi.fn(), terminate }), {
		trustedRoots: createTrustedRootRegistry(),
	});

	try {
		session.onOpen();
		session.onMessage(createControllerMessage("heartbeat.ping", { sentAt: 1 }));
		await vi.advanceTimersByTimeAsync(14_999);
		stalledMs = CONTROLLER_SILENCE_TIMEOUT_MS;
		await vi.advanceTimersByTimeAsync(1);
		session.onMessage(createControllerMessage("heartbeat.ping", { sentAt: 2 }));
		await vi.advanceTimersByTimeAsync(CONTROLLER_SILENCE_TIMEOUT_MS - 1);

		expect(terminate).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1);

		expect(terminate).toHaveBeenCalledOnce();
	} finally {
		session.close();
	}
});

test("repeated event loop stalls do not keep a silent socket alive", async () => {
	vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
	const now = performance.now.bind(performance);
	let stalledMs = 0;
	vi.spyOn(performance, "now").mockImplementation(() => now() + stalledMs);
	const terminate = vi.fn();
	const session = createControllerSession(fromPartial({ send: vi.fn(), terminate }), {
		trustedRoots: createTrustedRootRegistry(),
	});

	try {
		session.onOpen();
		await vi.advanceTimersByTimeAsync(CONTROLLER_SILENCE_TIMEOUT_MS - 5_001);
		stalledMs += 5_000;
		await vi.advanceTimersByTimeAsync(1);

		expect(terminate).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(4_999);
		stalledMs += 5_000;
		await vi.advanceTimersByTimeAsync(1);

		expect(terminate).toHaveBeenCalledOnce();
	} finally {
		session.close();
	}
});

test("keeps a controller connection that keeps sending heartbeats", async () => {
	vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
	const terminate = vi.fn();
	const session = createControllerSession(fromPartial({ send: vi.fn(), terminate }), {
		trustedRoots: createTrustedRootRegistry(),
	});

	try {
		session.onOpen();

		for (let tick = 0; tick < 20; tick++) {
			session.onMessage(createControllerMessage("heartbeat.ping", { sentAt: tick }));
			await vi.advanceTimersByTimeAsync(15_000);
		}

		expect(terminate).not.toHaveBeenCalled();
	} finally {
		session.close();
	}
});

test("rejects a retry after reconnect until the previous post-hook finishes", async () => {
	const jobs = createUpdateJobs();
	const finishHook = Promise.withResolvers<void>();
	const hookStarted = vi.fn();
	const webhook = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			await request.text();
			hookStarted();
			await finishHook.promise;
			return new Response(null, { status: 204 });
		},
	});
	const trustedRoots = createTrustedRootRegistry({
		roots: [{ id: "data", label: "Data", path: os.tmpdir(), allowBackup: true }],
	});
	const send = vi.fn<(message: string) => void>();
	const connect = () => createControllerSession(fromPartial({ send }), { trustedRoots, updateJobs: jobs });
	const dispatch = (session: ReturnType<typeof connect>, jobId: string) =>
		session.onMessage(
			createControllerMessage(
				"backup.run",
				createRunPayload({
					jobId,
					source: { rootId: "data", relativePath: "" },
					webhooks: { pre: null, post: { url: new URL("/post", webhook.url).href } },
					webhookAllowedOrigins: [webhook.url.origin],
				}),
			),
		);
	const messages = () => send.mock.calls.map(([wire]) => JSON.parse(wire));

	const restic = vi
		.spyOn(resticServer, "createRestic")
		.mockReturnValue(
			fromPartial({ backup: () => Effect.succeed({ exitCode: 0, result: null, warningDetails: null }) }),
		);
	const first = connect();
	const reconnect = connect();

	try {
		dispatch(first, "original");
		await vi.waitFor(() => expect(hookStarted).toHaveBeenCalledOnce());
		first.close();

		dispatch(reconnect, "too-early");
		await vi.waitFor(() =>
			expect(messages()).toContainEqual(
				expect.objectContaining({
					type: "backup.failed",
					payload: expect.objectContaining({
						jobId: "too-early",
						error: expect.stringContaining("still finishing"),
					}),
				}),
			),
		);
		expect(restic).toHaveBeenCalledOnce();

		finishHook.resolve();
		await vi.waitFor(() => expect(jobs.isIdle()).toBe(true));
		dispatch(reconnect, "retry");
		await vi.waitFor(() =>
			expect(messages()).toContainEqual(
				expect.objectContaining({
					type: "backup.completed",
					payload: expect.objectContaining({ jobId: "retry" }),
				}),
			),
		);
		expect(restic).toHaveBeenCalledTimes(2);
	} finally {
		finishHook.resolve();
		first.close();
		reconnect.close();
		await Effect.runPromise(jobs.close);
		await webhook.stop(true);
	}
});

test("admits jobs while staging and rejects backup dispatch while committing", async () => {
	const jobs = createUpdateJobs();
	const outboundMessages: string[] = [];
	const trustedRoots = createTrustedRootRegistry({
		roots: [{ id: "data", label: "Data", path: os.tmpdir(), allowBackup: true }],
	});
	const session = createControllerSession(
		fromPartial({ send: (message: string) => outboundMessages.push(message) }),
		{ trustedRoots, updateJobs: jobs },
	);

	const parsedMessages = () =>
		outboundMessages.flatMap((message) => {
			const parsed = parseAgentMessage(message);
			return parsed?.success ? [parsed.data] : [];
		});

	let enteredRestic = false;
	let aborted = false;
	let finishCleanup: (() => void) | undefined;
	const backup: ReturnType<typeof resticServer.createRestic>["backup"] = (_config, _source, options) =>
		Effect.callback((resume) => {
			enteredRestic = true;
			options.signal?.addEventListener(
				"abort",
				() => {
					aborted = true;
					finishCleanup = () => resume(Effect.succeed({ exitCode: 0, result: null, warningDetails: null }));
				},
				{ once: true },
			);
		});
	const restic = vi.spyOn(resticServer, "createRestic").mockReturnValue(fromPartial({ backup }));
	const dispatch = (jobId: string) =>
		session.onMessage(
			createControllerMessage(
				"backup.run",
				createRunPayload({
					jobId,
					source: { rootId: "data", relativePath: "" },
				}),
			),
		);

	try {
		session.onOpen();
		dispatch("in-progress");
		await vi.waitFor(() => expect(enteredRestic).toBe(true));
		expect(jobs.beginCommit()).toBe(false);
		expect(parsedMessages()).toContainEqual(
			expect.objectContaining({
				type: "agent.ready",
				payload: expect.objectContaining({
					capabilities: expect.objectContaining({ selfUpdate: "systemd" }),
				}),
			}),
		);
	} finally {
		session.close();
	}

	await vi.waitFor(() => expect(aborted).toBe(true));
	expect(jobs.beginCommit()).toBe(false);
	finishCleanup?.();
	await vi.waitFor(() => expect(jobs.isIdle()).toBe(true));
	expect(jobs.beginCommit()).toBe(true);

	const reconnect = createControllerSession(
		fromPartial({ send: (message: string) => outboundMessages.push(message) }),
		{ trustedRoots, updateJobs: jobs },
	);
	try {
		reconnect.onMessage(createControllerMessage("backup.run", createRunPayload({ jobId: "too-late" })));
		await vi.waitFor(() =>
			expect(parsedMessages()).toContainEqual(
				expect.objectContaining({
					type: "backup.failed",
					payload: expect.objectContaining({ jobId: "too-late", error: "Agent is restarting for an update" }),
				}),
			),
		);
		expect(restic).toHaveBeenCalledTimes(1);
	} finally {
		reconnect.close();
	}
});

test("defers an agent update during restore and rejects restores once the update commits", async () => {
	vi.spyOn(sandbox, "getRestoreSandbox").mockReturnValue({ kind: "bubblewrap", command: "/fixture/bwrap" });
	const directory = await fs.mkdtemp(path.join(process.cwd(), "restore-update-"));
	const jobs = createUpdateJobs();
	const finishRestore = Promise.withResolvers<void>();
	const messages: string[] = [];
	const restore = vi.fn(() =>
		Effect.promise(() => finishRestore.promise).pipe(
			Effect.as({ message_type: "summary" as const, files_restored: 1, files_skipped: 0 }),
		),
	);
	vi.spyOn(resticServer, "createRestic").mockReturnValue(fromPartial({ restore }));

	const roots = createTrustedRootRegistry({
		roots: [{ id: "data", label: "Data", path: directory, allowBackup: true, allowRestore: true }],
	});
	let idleAtCompletion: boolean | undefined;
	const send = (wire: string) => {
		if (parseAgentMessage(wire)?.data?.type === "restore.completed") idleAtCompletion = jobs.isIdle();
		messages.push(wire);
	};
	const session = createControllerSession(fromPartial({ send }), {
		trustedRoots: roots,
		updateJobs: jobs,
	});
	const dispatch = (restoreId: string) =>
		session.onMessage(
			createControllerMessage("restore.run", {
				restoreId,
				organizationId: "org-1",
				repositoryId: "repo-1",
				snapshotId: "snapshot-1",
				target: "recovered",
				targetRootId: "data",
				repositoryConfig: { backend: "rest", url: "https://repository.example.test/backup" },
				runtime: { password: "fixture" },
				options: { organizationId: "org-1" },
			}),
		);
	const parsedMessages = () => messages.map((message) => parseAgentMessage(message)?.data);

	try {
		dispatch("active");
		await vi.waitFor(() => expect(restore).toHaveBeenCalledOnce());
		dispatch("active");
		await vi.waitFor(() =>
			expect(parsedMessages()).toContainEqual(
				expect.objectContaining({
					type: "restore.failed",
					payload: expect.objectContaining({ restoreId: "active", error: "This job is already running" }),
				}),
			),
		);
		expect(jobs.beginCommit()).toBe(false);

		finishRestore.resolve();
		await vi.waitFor(() => expect(jobs.isIdle()).toBe(true));
		expect(idleAtCompletion).toBe(false);
		expect(parsedMessages()).toContainEqual(
			expect.objectContaining({
				type: "restore.completed",
				payload: expect.objectContaining({ restoreId: "active" }),
			}),
		);
		expect(jobs.beginCommit()).toBe(true);

		dispatch("rejected");
		await vi.waitFor(() =>
			expect(parsedMessages()).toContainEqual(
				expect.objectContaining({
					type: "restore.failed",
					payload: expect.objectContaining({
						restoreId: "rejected",
						error: "Agent is restarting for an update",
					}),
				}),
			),
		);
		expect(restore).toHaveBeenCalledOnce();
	} finally {
		finishRestore.resolve();
		session.close();
		await Effect.runPromise(jobs.close);
		await fs.rm(directory, { recursive: true, force: true });
	}
});

test.each(["failed", "cancelled", "disconnected"])(
	"cleans up both repositories' credentials after a %s mirror copy",
	async (outcome) => {
		const password = "fixture-source-secret";
		const customPassword = "fixture-mirror-secret";
		const credentialsJson = JSON.stringify({ key: "fixture-cloud-secret" });
		const logs = (["debug", "info", "warn", "error"] as const).map((level) =>
			vi.spyOn(node.logger, level).mockImplementation(() => {}),
		);
		const messages: string[] = [];
		const session = createControllerSession(fromPartial({ send: (wire: string) => messages.push(wire) }), {
			trustedRoots: createTrustedRootRegistry({
				roots: [{ id: "disk", label: "Disk", path: process.cwd(), allowBackup: false, allowRepository: true }],
			}),
		});
		onTestFinished(() => session.close());
		const finish = Promise.withResolvers<node.SpawnResult>();
		const spawn = vi.spyOn(node, "safeSpawn").mockImplementation(({ signal }) => {
			signal?.addEventListener("abort", () => finish.reject(new Error("cancelled")), { once: true });
			return finish.promise;
		});
		const commandId = "copy";
		session.onMessage(
			createControllerMessage("restic.command", {
				commandId,
				organizationId: "org",
				repositoryConfig: { backend: "local", trustedRootId: "disk", path: "repo" },
				runtime: { password },
				command: {
					name: "restic.copy",
					tag: "daily",
					destinationConfig: {
						backend: "gcs",
						bucket: "mirror",
						projectId: "project",
						credentialsJson,
						isExistingRepository: true,
						customPassword,
					},
				},
			}),
		);

		await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
		const { args, env, signal } = spawn.mock.calls[0]![0];
		const source = env!.RESTIC_FROM_PASSWORD_FILE!;
		const destination = env!.RESTIC_PASSWORD_FILE!;
		const cloud = env!.GOOGLE_APPLICATION_CREDENTIALS!;
		expect(await fs.readFile(source, "utf8")).toBe(password);
		expect(await fs.readFile(destination, "utf8")).toBe(customPassword);
		expect(await fs.readFile(cloud, "utf8")).toBe(credentialsJson);

		if (outcome === "disconnected") {
			session.close();
			await vi.waitFor(() => expect(signal?.aborted).toBe(true));
			expect(messages).toHaveLength(0);
		} else {
			if (outcome === "cancelled") {
				session.onMessage(createControllerMessage("restic.cancel", { commandId }));
			} else {
				finish.resolve({ exitCode: 12, summary: "", error: password, stderr: credentialsJson });
			}
			await vi.waitFor(() => expect(messages).toHaveLength(1));
			expect(JSON.parse(messages[0]!)).toMatchObject({
				type: "restic.commandResult",
				payload: {
					commandId,
					status: "error",
					error: expect.stringContaining(outcome === "cancelled" ? "cancelled" : "Wrong repository password"),
				},
			});
		}
		for (const dir of new Set([source, destination, cloud].map((file) => path.dirname(file)))) {
			await vi.waitFor(async () => expect(fs.stat(dir)).rejects.toMatchObject({ code: "ENOENT" }));
		}
		const output = JSON.stringify([args, messages, logs.map((log) => log.mock.calls)]);
		for (const secret of [password, customPassword, "fixture-cloud-secret"]) expect(output).not.toContain(secret);
	},
);
