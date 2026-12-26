import type { AgentTarget } from "~/server/execution/planner";
import type { RepositoryBackend } from "@zerobyte/core/restic";
import { Cause, Effect, Latch, Option, Stream, SubscriptionRef, type Duration } from "effect";
import { logger } from "@zerobyte/core/node";
import { toMessage } from "@zerobyte/core/utils";
import type {
	BackupCancelPayload,
	ControllerMessage,
	BackupRunPayload,
	FilesystemCommand,
	RestoreCancelPayload,
	RestoreRunPayload,
} from "@zerobyte/contracts/agent-protocol";
import { AGENT_OFFLINE_MESSAGE, LOCAL_AGENT_ID } from "../constants";
import { agentsService } from "../agents.service";
import {
	createAgentConnection,
	type AgentConnection,
	type AgentConnectionData,
	type ConnectionEvent,
	type ControllerTransport,
} from "./connection";
import { ResticNotDispatched, type ResticCommandRequest } from "./restic-commands";

type AgentEventContext = { agentId: string; agentName: string };

export type AgentManagerEvent =
	(AgentEventContext & { type: "agent.disconnected" }) | (AgentEventContext & ConnectionEvent);

const closeTransport = (transport: ControllerTransport, code: number, reason: string) => {
	try {
		transport.close(code, reason);
	} catch (error) {
		logger.warn(`Failed to close agent socket: ${toMessage(error)}`);
	}
};

export const createAgentController = (onEvent: (event: AgentManagerEvent) => void | Promise<void>) => {
	const connections = new Map<string, AgentConnection>();
	const readiness = Effect.runSync(SubscriptionRef.make(0));

	let running = false;

	const signalReadiness = SubscriptionRef.update(readiness, (version) => version + 1);

	const emit = (event: AgentManagerEvent) =>
		Effect.tryPromise({
			try: async () => onEvent(event),
			catch: (error) => new Error(`Agent event ${event.type} failed: ${toMessage(error)}`),
		});

	const retire = (connection: AgentConnection) =>
		Effect.gen(function* () {
			const { agentId, agentName } = connection.data;

			if (connections.get(agentId) === connection) {
				yield* Effect.tryPromise(() => agentsService.markAgentOffline(connection.data)).pipe(
					Effect.catch((error) =>
						logger.effect.error(`Failed to mark agent ${agentId} offline: ${toMessage(error)}`),
					),
				);
			}

			yield* emit({ type: "agent.disconnected", agentId, agentName }).pipe(
				Effect.catch((error) => logger.effect.error(toMessage(error))),
			);

			if (connections.get(agentId) === connection) connections.delete(agentId);
			yield* signalReadiness;
		});

	const findConnection = (data: AgentConnectionData) => {
		const connection = connections.get(data.agentId);

		return connection?.data.id === data.id ? connection : undefined;
	};

	const isReady = (agentId: string) => connections.get(agentId)?.isReady() ?? false;

	const findRepositoryAgent = (targets: readonly AgentTarget[], backend: RepositoryBackend) =>
		targets.find(({ agentId, organizationId }) => {
			const connection = connections.get(agentId);
			if (!connection?.canRunRestic(organizationId, backend)) return false;
			return agentId === LOCAL_AGENT_ID || !agentsService.isJobDispatchFenced(agentId);
		});

	const waitUntil = (ready: () => boolean) =>
		SubscriptionRef.changes(readiness).pipe(
			Stream.filter(() => !running || ready()),
			Stream.runHead,
		);

	const open = (data: AgentConnectionData, transport: ControllerTransport) =>
		Effect.gen(function* () {
			if (!running) return closeTransport(transport, 1008, "controller_stopping");

			const previous = connections.get(data.agentId);
			const previousClosed = Latch.makeUnsafe(!previous);
			const connection: AgentConnection = createAgentConnection(data, transport, {
				onEvent: (event) => emit({ ...event, agentId: data.agentId, agentName: data.agentName }),
				onReady: signalReadiness,
				onClosed: previousClosed.whenOpen(Effect.suspend(() => retire(connection))),
			});

			connections.set(data.agentId, connection);

			if (previous) yield* previous.close("connection_replaced").pipe(Effect.ensuring(previousClosed.open));

			yield* connection.start;
		});

	const disconnect = (agentId: string) =>
		Effect.suspend(() => {
			const connection = connections.get(agentId);

			if (!connection) return Effect.succeed(false);

			return connection.disconnect.pipe(Effect.as(true));
		});

	const dispatch = (
		agentId: string,
		admits: (connection: AgentConnection) => boolean,
		createMessage: () => ControllerMessage,
	) =>
		Effect.suspend(() => {
			const connection = connections.get(agentId);

			return connection && admits(connection) ? connection.send(createMessage()) : Effect.succeed(false);
		});

	const runSocketEffect = (data: AgentConnectionData, effect: Effect.Effect<void>) =>
		Effect.runPromise(
			effect.pipe(
				Effect.catchCause((cause) =>
					logger.effect.error(
						`Agent connection ${data.id} for ${data.agentId} failed: ${Cause.pretty(cause)}`,
					),
				),
			),
		);

	const socket = {
		open: (data: AgentConnectionData, transport: ControllerTransport) =>
			runSocketEffect(data, open(data, transport)),

		message: (data: AgentConnectionData, transport: ControllerTransport, text: string | null) => {
			if (text === null) {
				closeTransport(transport, 1003, "text_messages_only");
				return Promise.resolve();
			}

			return runSocketEffect(
				data,
				Effect.suspend(() => findConnection(data)?.receive(text) ?? Effect.void),
			);
		},

		close: (data: AgentConnectionData) =>
			runSocketEffect(
				data,
				Effect.suspend(() => findConnection(data)?.close("connection_closed") ?? Effect.void),
			),
	};

	const start = Effect.sync(() => {
		running = true;
	});

	const stop = Effect.gen(function* () {
		running = false;

		yield* Effect.forEach([...connections.values()], (connection) => connection.close("controller_shutdown"), {
			concurrency: "unbounded",
			discard: true,
		});

		yield* signalReadiness;
	});

	return {
		start,
		stop,
		isRunning: () => running,
		socket,
		disconnect,
		isReady,
		signalReadiness,

		waitForReady: (agentId: string, timeout: Duration.Input) =>
			waitUntil(() => isReady(agentId)).pipe(
				Effect.timeoutOption(timeout),
				Effect.map(() => isReady(agentId)),
			),

		findRepositoryAgent,
		waitForRepositoryAgent: (targets: readonly AgentTarget[], backend: RepositoryBackend) =>
			waitUntil(() => findRepositoryAgent(targets, backend) !== undefined).pipe(
				// An update lease can expire without a connection or maintenance event.
				Effect.timeoutOption("30 seconds"),
				Effect.repeat({ while: Option.isNone }),
				Effect.map(() => running),
			),

		sendBackup: (agentId: string, payload: BackupRunPayload) =>
			dispatch(
				agentId,
				(connection) =>
					connection.canBackup(payload.organizationId, payload.source.rootId) &&
					connection.canUseRepository(payload.repositoryConfig) &&
					(agentId === LOCAL_AGENT_ID || !agentsService.isJobDispatchFenced(agentId)),
				() => ({ type: "backup.run", payload }),
			),

		cancelBackup: (agentId: string, payload: BackupCancelPayload) =>
			dispatch(
				agentId,
				(connection) => connection.isReady(),
				() => ({ type: "backup.cancel", payload }),
			),

		sendRestore: (agentId: string, payload: RestoreRunPayload) =>
			dispatch(
				agentId,
				(connection) =>
					connection.canRestore(payload.organizationId, payload.targetRootId) &&
					connection.canUseRepository(payload.repositoryConfig) &&
					(agentId === LOCAL_AGENT_ID || !agentsService.isJobDispatchFenced(agentId)),
				() => ({ type: "restore.run", payload }),
			),

		cancelRestore: (agentId: string, payload: RestoreCancelPayload) =>
			dispatch(
				agentId,
				(connection) => connection.isReady(),
				() => ({ type: "restore.cancel", payload }),
			),

		runFilesystemCommand: (agentId: string, organizationId: string, command: FilesystemCommand) =>
			Effect.suspend(() => {
				const connection = connections.get(agentId);

				if (!connection?.canRunFilesystemCommand(command, organizationId)) return Effect.succeed(null);

				return connection.runFilesystemCommand(command);
			}),

		runResticCommand: (agentId: string, request: ResticCommandRequest) =>
			Effect.suspend(() => {
				const connection = connections.get(agentId);

				if (request.signal?.aborted)
					return Effect.fail(new Error(`Restic command ${request.command.name} was cancelled`));
				if (!connection?.isReady())
					return Effect.fail(new ResticNotDispatched({ message: AGENT_OFFLINE_MESSAGE }));
				if (
					!connection.canRunRestic(request.organizationId, request.repositoryConfig.backend, request.command)
				) {
					const message =
						request.command.name === "restic.copy"
							? "The machine cannot run this mirror. Check HTTPS, storage permissions and agent version."
							: "This machine cannot run repository tasks. Check HTTPS and the agent version.";
					return Effect.fail(new ResticNotDispatched({ message }));
				}
				if (!connection.canUseRepository(request.repositoryConfig)) {
					return Effect.fail(
						new Error("Check the storage permissions for this repository folder on the machine."),
					);
				}
				if (agentsService.isJobDispatchFenced(agentId)) {
					return Effect.fail(
						new ResticNotDispatched({
							message: "The agent is updating. Try again after the update finishes.",
						}),
					);
				}

				return connection.runResticCommand(request);
			}),
	};
};

export type AgentController = ReturnType<typeof createAgentController>;
