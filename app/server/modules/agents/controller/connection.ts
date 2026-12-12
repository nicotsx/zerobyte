import { Cause, Data, Deferred, Effect, Exit, Fiber, Queue } from "effect";
import { logger, createConnectionDiagnostics } from "@zerobyte/core/node";
import { toMessage } from "@zerobyte/core/utils";
import { createResticError } from "@zerobyte/core/restic/server";
import {
	createControllerMessage,
	decodeAgentFrame,
	getAgentStartupRejection,
	type AgentFrame,
	type AgentCapabilities,
	type AgentMessage,
	type AgentProtocolRejection,
	type ControllerMessage,
	type FilesystemCommand,
	type FilesystemCommandResponsePayload,
	type ResticCommandPayload,
	type ResticCommandResponsePayload,
} from "@zerobyte/contracts/agent-protocol";
import { trustedRootAllows } from "@zerobyte/contracts/volumes";
import { agentsService } from "../agents.service";
import type { AgentIdentity } from "../helpers/tokens";
import { serverHasRuntimeFeature } from "../../../lib/permission-service";
import { createAgentMessageInbox, MAX_AGENT_INBOUND_BYTES } from "./message-inbox";

const MAX_QUEUED_MESSAGES = 64;
const READY_TIMEOUT_MS = 10_000;
const LIVENESS_TIMEOUT_MS = 45_000;
const LIVENESS_CHECK_INTERVAL_MS = 5_000;
const MAX_RESTIC_COMMAND_RESULT_LENGTH = 64 * 1024 * 1024;

export type AgentConnectionData = AgentIdentity & { id: string; connectionSecurity?: "secure" | "insecure" };

export type ControllerTransport = {
	send: (message: string) => number | void;
	close: (code?: number, reason?: string) => void;
	readonly bufferedAmount?: number;
};

export type ConnectionEvent =
	| Exclude<AgentMessage, { type: "filesystem.commandResult" | "restic.commandResult" }>
	| { type: "agent.protocolRejected"; payload: AgentProtocolRejection };

type ConnectionHooks = {
	onEvent: (event: ConnectionEvent) => Effect.Effect<void, Error>;
	onReady: Effect.Effect<void>;
	onClosed: Effect.Effect<void>;
};

type PendingCommand = { deferred: Deferred.Deferred<FilesystemCommandResponsePayload, Error>; name: string };

type PendingResticCommand = {
	name: string;
	deferred: Deferred.Deferred<unknown, Error>;

	chunks: string[];
	chunkLength: number;
};

export type ResticCommandRequest = Omit<ResticCommandPayload, "commandId"> & {
	signal?: AbortSignal;
};

export class AgentSessionClosed extends Data.TaggedError("AgentSessionClosed")<{ message: string }> {}

const receiveResticCommandResult = (pending: PendingResticCommand, payload: ResticCommandResponsePayload) =>
	Effect.gen(function* () {
		if (payload.status === "error") {
			const error =
				payload.resticExitCode === undefined
					? new Error(payload.error)
					: createResticError(payload.resticExitCode, "");

			return yield* Deferred.fail(pending.deferred, error);
		}

		pending.chunkLength += payload.data.length;
		if (pending.chunkLength > MAX_RESTIC_COMMAND_RESULT_LENGTH) {
			return yield* Deferred.fail(
				pending.deferred,
				new Error(
					`Restic command ${pending.name} returned more than ${MAX_RESTIC_COMMAND_RESULT_LENGTH} characters`,
				),
			);
		}

		if (payload.status === "chunk") {
			pending.chunks.push(payload.data);
			return;
		}

		const result = yield* Effect.try({
			try: () => JSON.parse([...pending.chunks, payload.data].join("")) as unknown,
			catch: () => new Error(`Restic command ${pending.name} returned an invalid result`),
		});

		return yield* Deferred.succeed(pending.deferred, result);
	}).pipe(Effect.catch((error) => Deferred.fail(pending.deferred, error)));

class ConnectionClosed extends Data.TaggedError("ConnectionClosed")<{ reason: string; code: number }> {}

export type AgentConnection = ReturnType<typeof createAgentConnection>;

export const createAgentConnection = (
	data: AgentConnectionData,
	transport: ControllerTransport,
	hooks: ConnectionHooks,
) => {
	const started = Effect.runSync(Deferred.make<void>());
	const inbox = createAgentMessageInbox();
	const heartbeatUpdates = Effect.runSync(Queue.sliding<number>(1));
	const outbound = Effect.runSync(Queue.bounded<{ message: ControllerMessage; wire: string }>(MAX_QUEUED_MESSAGES));
	const pendingCommands = new Map<string, PendingCommand>();
	const pendingResticCommands = new Map<string, PendingResticCommand>();

	const readyDeadline = performance.now() + READY_TIMEOUT_MS;
	let livenessDeadline = performance.now() + LIVENESS_TIMEOUT_MS;
	let lastLivenessCheckAt = performance.now();
	let heartbeatPersistenceStartedAt: number | null = null;
	let capabilities: AgentCapabilities | null = null;
	let closeReason: string | null = null;

	const diagnostics = createConnectionDiagnostics(
		data.id,
		() => {
			let heartbeatPersistenceMs: number | null = null;

			if (heartbeatPersistenceStartedAt !== null) {
				heartbeatPersistenceMs = Math.round(performance.now() - heartbeatPersistenceStartedAt);
			}

			return {
				agentId: data.agentId,
				...inbox.snapshot(),
				pendingHeartbeatUpdates: Queue.sizeUnsafe(heartbeatUpdates),
				heartbeatPersistenceMs,
				outboundQueuedMessages: Queue.sizeUnsafe(outbound),
				transportBufferedBytes: transport.bufferedAmount ?? null,
			};
		},
		LIVENESS_CHECK_INTERVAL_MS,
	);

	const recordHeartbeat = (sentAt: number) => {
		livenessDeadline = performance.now() + LIVENESS_TIMEOUT_MS;
		diagnostics.onHeartbeatProcessed("pong", sentAt);
		Queue.offerUnsafe(heartbeatUpdates, Date.now());
	};

	const closeTransport = (reason: string, code: number) => {
		if (closeReason !== null) return;

		closeReason = reason;

		try {
			transport.close(code, reason);
		} catch (error) {
			logger.warn(`Failed to close agent ${data.agentId}: ${toMessage(error)}`);
		}
	};

	const send = (message: ControllerMessage) =>
		Effect.suspend(() => {
			if (closeReason !== null) return Effect.succeed(false);

			return Effect.try(() => createControllerMessage(message.type, message.payload)).pipe(
				Effect.flatMap((wire) =>
					Queue.offer(outbound, { message, wire }).pipe(Effect.catchCause(() => Effect.succeed(false))),
				),
				Effect.tap((accepted) =>
					Effect.sync(() => {
						if (accepted && message.type === "heartbeat.ping") diagnostics.onPingQueued();
					}),
				),
			);
		});

	const abortResticCommand = (commandId: string, name: string, signal: AbortSignal | undefined) =>
		signal === undefined
			? Effect.never
			: Effect.callback<never, Error>((resume) => {
					const onAbort = () =>
						resume(
							send({ type: "restic.cancel", payload: { commandId } }).pipe(
								Effect.andThen(Effect.fail(new Error(`Restic command ${name} was cancelled`))),
							),
						);

					if (signal.aborted) return onAbort();

					signal.addEventListener("abort", onAbort, { once: true });
					return Effect.sync(() => signal.removeEventListener("abort", onAbort));
				});

	const rejectStartup = (rejection: AgentProtocolRejection) =>
		Effect.gen(function* () {
			yield* logger.effect.warn(`Rejecting startup message from agent ${data.agentId}: ${rejection.reason}`);
			if (
				data.agentKind === "remote" &&
				(rejection.reason === "agent_too_old" || rejection.reason === "agent_too_new")
			) {
				yield* Effect.tryPromise(() =>
					agentsService.markAgentProtocolRejected(data, {
						protocolVersion: rejection.protocolVersion,
						agentVersion: rejection.agentVersion,
						selfUpdate: rejection.selfUpdate,
						connectionSecurity: data.connectionSecurity ?? null,
						...(rejection.hostname !== undefined && { hostname: rejection.hostname }),
						platform: rejection.platform,
					}),
				).pipe(
					Effect.catch((error) =>
						logger.effect.warn(
							`Failed to persist protocol rejection for agent ${data.agentId}: ${toMessage(error.cause)}`,
						),
					),
				);
			}

			yield* hooks.onEvent({ type: "agent.protocolRejected", payload: rejection });

			return yield* new ConnectionClosed({ reason: rejection.reason, code: 1002 });
		});

	const handleMessage = (frame: AgentFrame) =>
		Effect.gen(function* () {
			if (capabilities === null) {
				const rejection = getAgentStartupRejection(frame);
				if (rejection) return yield* rejectStartup(rejection);
			} else if (frame.type === "agent.ready") {
				capabilities = null;
				return yield* new ConnectionClosed({ reason: "duplicate_agent_ready", code: 1002 });
			}

			const { message } = frame;
			if (message === null) return yield* logger.effect.warn(`Invalid JSON from agent ${data.agentId}`);
			if (!message.success) {
				return yield* logger.effect.warn(
					`Invalid agent message from ${data.agentId}: ${message.error.message}`,
				);
			}

			const event = message.data;

			diagnostics.onProcessing(event.type);

			switch (event.type) {
				case "agent.ready": {
					const readyAt = Date.now();
					const metadata = {
						...event.payload.capabilities,
						connectionSecurity: data.connectionSecurity ?? null,
						protocolVersion: event.payload.protocolVersion,
						protocolCompatible: true,
						hostname: event.payload.hostname,
						platform: event.payload.platform,
					};

					const agent = yield* Effect.tryPromise(() =>
						agentsService.markAgentOnline(data, metadata, readyAt),
					);

					if (!agent) return yield* new ConnectionClosed({ reason: "credential_changed", code: 1008 });

					livenessDeadline = performance.now() + LIVENESS_TIMEOUT_MS;
					capabilities = event.payload.capabilities;

					yield* logger.effect.info(`Agent "${data.agentName}" (${data.agentId}) is ready`);
					return yield* hooks.onReady;
				}
				case "heartbeat.pong":
					recordHeartbeat(event.payload.sentAt);
					return;
				case "filesystem.commandResult": {
					const pending = pendingCommands.get(event.payload.commandId);

					if (!pending) {
						return yield* logger.effect.warn(
							`Received response for unknown filesystem command ${event.payload.commandId}`,
						);
					}

					return yield* Deferred.succeed(pending.deferred, event.payload);
				}
				case "restic.commandResult": {
					const pending = pendingResticCommands.get(event.payload.commandId);

					if (!pending) {
						return yield* logger.effect.warn(
							`Received response for unknown restic command ${event.payload.commandId}`,
						);
					}

					yield* receiveResticCommandResult(pending, event.payload);

					if (event.payload.status !== "chunk") return;

					const { commandId } = event.payload;
					return yield* send(
						(yield* Deferred.isDone(pending.deferred))
							? { type: "restic.cancel", payload: { commandId } }
							: { type: "restic.resultAck", payload: { commandId } },
					);
				}
				default:
					return yield* hooks.onEvent(event);
			}
		}).pipe(
			Effect.catch((error) => {
				if (error instanceof ConnectionClosed) return Effect.fail(error);

				return logger.effect
					.error(`Inbound message from agent ${data.agentId} failed: ${toMessage(error)}`)
					.pipe(Effect.andThen(new ConnectionClosed({ reason: "inbound_processing_failed", code: 1011 })));
			}),
			Effect.ensuring(Effect.sync(diagnostics.onProcessed)),
			Effect.uninterruptible,
		);

	const register = Effect.tryPromise(() => agentsService.markAgentConnecting(data)).pipe(
		Effect.uninterruptible,
		Effect.tapError((error) =>
			logger.effect.error(`Agent connection ${data.id} for ${data.agentId} failed: ${toMessage(error)}`),
		),
		Effect.mapError(() => new ConnectionClosed({ reason: "registration_failed", code: 1011 })),
		Effect.filterOrFail(Boolean, () => new ConnectionClosed({ reason: "credential_changed", code: 1008 })),
	);

	const persistHeartbeats = Effect.forever(
		Queue.take(heartbeatUpdates).pipe(
			Effect.flatMap((seenAt) =>
				Effect.tryPromise(() => {
					heartbeatPersistenceStartedAt = performance.now();
					return agentsService.markAgentSeen(data, seenAt);
				}).pipe(
					Effect.ensuring(
						Effect.sync(() => {
							heartbeatPersistenceStartedAt = null;
						}),
					),
					Effect.uninterruptible,
				),
			),
			Effect.catch((error) =>
				logger.effect
					.error(`Heartbeat persistence for agent ${data.agentId} failed: ${toMessage(error)}`)
					.pipe(Effect.andThen(new ConnectionClosed({ reason: "inbound_processing_failed", code: 1011 }))),
			),
		),
	);

	const processInbox = Effect.forever(inbox.take.pipe(Effect.flatMap(handleMessage)));

	const processOutbound = Effect.forever(
		Queue.take(outbound).pipe(
			Effect.flatMap(({ message, wire }) =>
				Effect.try({
					try: () => transport.send(wire),
					catch: toMessage,
				}).pipe(
					Effect.tap((sent) =>
						Effect.sync(() => {
							if (sent !== 0 && message.type === "heartbeat.ping") {
								diagnostics.onHeartbeatSent("ping", message.payload.sentAt);
							}
						}),
					),
				),
			),
			Effect.filterOrFail(
				(sent) => sent !== 0,
				() => "connection issue",
			),
			Effect.tapError((reason) => logger.effect.error(`Failed to send to agent ${data.agentId}: ${reason}`)),
			Effect.mapError(() => new ConnectionClosed({ reason: "transport_send_failed", code: 1000 })),
		),
	);

	const checkLiveness = Effect.forever(
		Effect.gen(function* () {
			yield* Effect.sleep(LIVENESS_CHECK_INTERVAL_MS);

			const now = performance.now();
			const elapsed = now - lastLivenessCheckAt;
			lastLivenessCheckAt = now;

			const responseWindowExtended = elapsed >= 2 * LIVENESS_CHECK_INTERVAL_MS;

			// After missing a full check interval, allow a fresh heartbeat round trip before declaring the agent lost.
			if (responseWindowExtended) livenessDeadline = now + LIVENESS_TIMEOUT_MS;

			const timer = diagnostics.checkTimer();

			if (responseWindowExtended || Math.abs(timer.clockDriftMs) >= LIVENESS_CHECK_INTERVAL_MS) {
				logger.warn(
					"Controller heartbeat timer delayed or clock changed",
					JSON.stringify({
						...diagnostics.snapshot(),
						...timer,
						responseWindowExtended,
					}),
				);
			}

			if (capabilities === null && now >= readyDeadline) {
				return yield* new ConnectionClosed({ reason: "agent_ready_timeout", code: 1001 });
			}

			if (capabilities !== null && now >= livenessDeadline) {
				logger.warn("Agent heartbeat timed out", JSON.stringify(diagnostics.snapshot()));
				return yield* new ConnectionClosed({ reason: "heartbeat_timeout", code: 1001 });
			}
		}),
	);

	const sendHeartbeats = Effect.forever(
		Effect.sleep("15 seconds").pipe(
			Effect.andThen(Effect.suspend(() => send({ type: "heartbeat.ping", payload: { sentAt: Date.now() } }))),
			Effect.catch((error) => logger.effect.error(`Failed to queue agent heartbeat: ${toMessage(error)}`)),
		),
	);

	const release = Effect.gen(function* () {
		closeTransport("connection_closed", 1000);

		for (const pending of pendingCommands.values()) {
			yield* Deferred.fail(
				pending.deferred,
				new Error(`Agent session closed before filesystem command ${pending.name} completed`),
			);
		}

		for (const pending of pendingResticCommands.values()) {
			yield* Deferred.fail(
				pending.deferred,
				new AgentSessionClosed({
					message: `Agent session closed before restic command ${pending.name} completed`,
				}),
			);
		}

		pendingCommands.clear();
		pendingResticCommands.clear();

		yield* inbox.shutdown;
		yield* Queue.shutdown(heartbeatUpdates);
		yield* Queue.shutdown(outbound);
		yield* hooks.onClosed;
	});

	const fiber = Effect.runFork(
		Deferred.await(started).pipe(
			Effect.andThen(register),
			Effect.andThen(
				Effect.all([processInbox, processOutbound, persistHeartbeats, checkLiveness, sendHeartbeats], {
					concurrency: "unbounded",
					discard: true,
				}),
			),
			Effect.catch((closed) => Effect.sync(() => closeTransport(closed.reason, closed.code))),
			Effect.ensuring(release),
		),
	);

	const rejectMessageLimit = (incomingMessageBytes: number) => {
		logger.warn(
			"Agent inbound message limit exceeded",
			JSON.stringify({ ...diagnostics.snapshot(), incomingMessageBytes }),
		);
		closeTransport("message_limit", 1009);
		return Effect.sync(() => fiber.interruptUnsafe());
	};

	const close = (reason: string, code = 1000) =>
		Effect.suspend(() => {
			closeTransport(reason, code);
			return Fiber.interrupt(fiber);
		}).pipe(Effect.asVoid);

	const isReady = () => closeReason === null && capabilities !== null;

	const ownedBy = (organizationId: string) =>
		data.agentKind === "local" ||
		(serverHasRuntimeFeature("remoteAgents") && data.organizationId === organizationId);

	const canUseRepository = (config: ResticCommandPayload["repositoryConfig"]) => {
		if (config.backend !== "local") return data.agentKind === "local" || config.backend !== "rclone";
		if (data.agentKind === "local") return config.trustedRootId === undefined;
		return (
			capabilities?.trustedRoots?.some((root) => root.id === config.trustedRootId && root.canStoreRepository) ===
			true
		);
	};
	const canRestore = (organizationId: string, rootId?: string) =>
		isReady() &&
		ownedBy(organizationId) &&
		capabilities?.restore === true &&
		(data.agentKind === "local" ||
			(capabilities.restoreSandbox !== undefined &&
				capabilities.trustedRoots?.some(
					(root) => root.canRestore && (rootId === undefined || root.id === rootId),
				) === true));

	return {
		data,

		isReady,

		start: Deferred.succeed(started, undefined).pipe(Effect.asVoid),

		receive: (text: string) =>
			Effect.suspend(() => {
				if (closeReason !== null) return Effect.void;

				diagnostics.onReceived();

				const bytes = Buffer.byteLength(text);

				if (bytes > MAX_AGENT_INBOUND_BYTES) return rejectMessageLimit(bytes);

				const frame = decodeAgentFrame(text);
				const { message } = frame;

				if (capabilities !== null && message?.success && message.data.type === "heartbeat.pong") {
					recordHeartbeat(message.data.payload.sentAt);
					return Effect.void;
				}

				if (!inbox.offer(frame, bytes)) return rejectMessageLimit(bytes);

				return Effect.void;
			}),

		close,

		canBackup: (organizationId: string) =>
			isReady() && ownedBy(organizationId) && capabilities?.trustedRoots?.some((root) => root.canBackup) === true,

		canRunRestic: ({ organizationId, repositoryConfig }: ResticCommandRequest) =>
			data.agentKind === "remote" &&
			isReady() &&
			ownedBy(organizationId) &&
			repositoryConfig.backend === "local" &&
			canUseRepository(repositoryConfig),
		canUseRepository,
		canRestore,

		canRunFilesystemCommand: (command: FilesystemCommand, organizationId: string) => {
			if (command.name === "filesystem.checkRestore") {
				return capabilities?.checkRestore === true && canRestore(organizationId);
			}
			return (
				isReady() &&
				ownedBy(organizationId) &&
				capabilities?.trustedRoots?.some(
					(root) =>
						root.id === command.source.rootId &&
						trustedRootAllows(root, command.name === "filesystem.browse" ? "browse" : "backup"),
				) === true
			);
		},

		send,

		runFilesystemCommand: (command: FilesystemCommand) => {
			const commandId = Bun.randomUUIDv7();

			return Effect.gen(function* () {
				const deferred = yield* Deferred.make<FilesystemCommandResponsePayload, Error>();

				pendingCommands.set(commandId, { deferred, name: command.name });

				if (!(yield* send({ type: "filesystem.command", payload: { commandId, command } }))) {
					return yield* Effect.fail(new Error(`Failed to queue filesystem command ${command.name}`));
				}

				return yield* Deferred.await(deferred).pipe(
					Effect.timeoutOrElse({
						duration: "60 seconds",
						orElse: () => Effect.fail(new Error(`Filesystem command ${command.name} timed out`)),
					}),
				);
			}).pipe(Effect.ensuring(Effect.sync(() => pendingCommands.delete(commandId))));
		},

		runResticCommand: ({ signal, ...request }: ResticCommandRequest) => {
			const commandId = Bun.randomUUIDv7();

			return Effect.gen(function* () {
				const deferred = yield* Deferred.make<unknown, Error>();

				pendingResticCommands.set(commandId, {
					name: request.command.name,
					deferred,

					chunks: [],
					chunkLength: 0,
				});

				if (!(yield* send({ type: "restic.command", payload: { ...request, commandId } }))) {
					return yield* new AgentSessionClosed({
						message: `Agent session closed before restic command ${request.command.name} could be sent`,
					});
				}

				return yield* Deferred.await(deferred).pipe(
					Effect.raceFirst(abortResticCommand(commandId, request.command.name, signal)),
					Effect.onExit((exit) =>
						Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
							? send({ type: "restic.cancel", payload: { commandId } }).pipe(Effect.asVoid)
							: Effect.void,
					),
				);
			}).pipe(Effect.ensuring(Effect.sync(() => pendingResticCommands.delete(commandId))));
		},
	};
};
