import { remoteAgent, type AgentEnvironment } from "./environment";
import { Effect, Exit, Queue, Scope } from "effect";
import {
	AGENT_PROTOCOL_VERSION,
	createAgentMessage,
	parseControllerMessage,
	type AgentCapabilities,
	type AgentMessage,
	type ControllerWireMessage,
} from "@zerobyte/contracts/agent-protocol";
import {
	logger,
	createConnectionDiagnostics,
	CONNECTION_DIAGNOSTIC_INTERVAL_MS,
	resolveResticHostname,
} from "@zerobyte/core/node";
import { toMessage } from "@zerobyte/core/utils";
import { handleControllerCommand } from "./commands";
import type { ControllerCommandContext, RunningJob } from "./context";
import { getTrustedRootDescriptors, type TrustedRootRegistry } from "./trusted-roots";
import { resticDeps } from "./restic/deps";
import { JobAlreadyRunning, UpdateCommitting, type UpdateJobs } from "./update-jobs";

export const CONTROLLER_SILENCE_TIMEOUT_MS = 90_000;

export type ControllerSession = {
	onOpen: () => void;
	onMessage: (data: unknown) => void;
	close: () => void;
};

export const createControllerSession = (
	ws: Bun.WebSocket,
	options: {
		trustedRoots: TrustedRootRegistry;
		configure?: AgentEnvironment["configure"];
		excludedPaths?: string[];
		resticVersion?: string;
		resticCommand?: string;
		bubblewrapCommand?: string;
		updateJobs?: UpdateJobs;
		updateTrial?: AgentCapabilities["updateTrial"];
	},
): ControllerSession => {
	const scope = Scope.makeUnsafe("parallel");
	const startWorker = (run: Effect.Effect<void, unknown>) =>
		Effect.runSync(Effect.forkIn(run, scope, { startImmediately: true }));

	let isClosed = false;
	let silence: { deadline: number; graceGranted: boolean } | undefined;

	const inboundQueue = Effect.runSync(Queue.bounded<ControllerWireMessage>(64));

	const runningJobs = new Map<string, RunningJob>();

	const { trustedRoots, configure = remoteAgent.configure } = options;
	const { paths, capabilities: features, commands } = configure(options);
	const capabilities: AgentCapabilities = {
		...features,
		agentVersion: process.env.ZEROBYTE_AGENT_VERSION ?? "dev",
		resticVersion: options.resticVersion,
		trustedRoots: getTrustedRootDescriptors(trustedRoots),
		updateTrial: options.updateTrial,
	};

	const diagnostics = createConnectionDiagnostics(Bun.randomUUIDv7(), () => ({
		inboundQueuedMessages: Queue.sizeUnsafe(inboundQueue),
		outboundQueuedMessages: 0,
		transportBufferedBytes: ws.bufferedAmount ?? null,
		activeJobs: runningJobs.size,
	}));

	const renewSilenceDeadline = () => {
		silence = { deadline: performance.now() + CONTROLLER_SILENCE_TIMEOUT_MS, graceGranted: false };
	};

	const terminateTransport = () => {
		try {
			ws.terminate();
		} catch (error) {
			logger.error(`Failed to terminate controller WebSocket: ${toMessage(error)}`);
		}
	};

	startWorker(
		Effect.forever(
			Effect.gen(function* () {
				yield* Effect.sleep(CONNECTION_DIAGNOSTIC_INTERVAL_MS);

				const timer = diagnostics.checkTimer();
				const missedTick = timer.timerDelayMs >= CONNECTION_DIAGNOSTIC_INTERVAL_MS;

				if (missedTick || Math.abs(timer.clockDriftMs) >= CONNECTION_DIAGNOSTIC_INTERVAL_MS) {
					logger.warn(
						"Agent session timer delayed or clock changed",
						JSON.stringify({ ...diagnostics.snapshot(), ...timer }),
					);
				}

				if (isClosed || silence === undefined) return;

				const now = performance.now();
				if (now < silence.deadline) return;

				// A delayed timer can run before the socket delivers heartbeats that are already waiting.
				if (missedTick && !silence.graceGranted) {
					silence = { deadline: now + CONNECTION_DIAGNOSTIC_INTERVAL_MS, graceGranted: true };
					return;
				}

				logger.warn(
					"Controller stopped sending messages, dropping the connection to reconnect",
					JSON.stringify(diagnostics.snapshot()),
				);
				terminateTransport();
			}),
		),
	);

	const startJob: ControllerCommandContext["startJob"] = (jobId, job, run) =>
		Effect.gen(function* () {
			if (isClosed) return yield* new UpdateCommitting();
			if (runningJobs.has(jobId)) return yield* new JobAlreadyRunning();

			// The update coordinator also tracks jobs still finishing in previous sessions.
			const rejection = options.updateJobs?.admit(jobId, job.kind === "backup" ? job.scheduleId : undefined);
			if (rejection) return yield* rejection;
			runningJobs.set(jobId, job);

			const finish = Effect.sync(() => {
				runningJobs.delete(jobId);
				options.updateJobs?.finish(jobId);
			});
			const execution = run.pipe(Effect.ensuring(finish), Effect.interruptible);
			yield* options.updateJobs ? options.updateJobs.fork(execution) : Effect.forkChild(execution);
		}).pipe(Effect.uninterruptible);

	const closeSession = () => {
		if (isClosed) {
			return;
		}

		isClosed = true;

		logger.info("Agent session closed", JSON.stringify(diagnostics.snapshot()));

		void Effect.runPromise(
			Effect.sync(() => {
				for (const job of runningJobs.values()) job.abortController.abort();
			}).pipe(Effect.andThen(Queue.shutdown(inboundQueue)), Effect.ensuring(Scope.close(scope, Exit.void))),
		).catch((error) => logger.error(`Agent session cleanup failed: ${toMessage(error)}`));
	};

	const send = (message: AgentMessage) =>
		Effect.gen(function* () {
			if (isClosed) return;
			const wire = yield* Effect.try(() => createAgentMessage(message.type, message.payload));

			try {
				ws.send(wire);
			} catch (error) {
				logger.error(`Closing agent session after an outbound websocket send failed: ${toMessage(error)}`);
				terminateTransport();
				closeSession();
				return;
			}
			if (message.type === "heartbeat.pong") diagnostics.onHeartbeatSent("pong", message.payload.sentAt);
		});

	const commandContext: ControllerCommandContext = {
		...commands,
		startJob,
		trustedRoots,
		resticDeps: (password) => resticDeps(password, options.resticCommand, paths),
		getRunningJob: (jobId) => Effect.sync(() => runningJobs.get(jobId)),
		send,
	};

	startWorker(
		Effect.forever(
			Effect.gen(function* () {
				const data = yield* Queue.take(inboundQueue);
				const parsed = parseControllerMessage(data);

				if (parsed === null) {
					logger.warn("Agent received invalid JSON");
					return;
				}

				if (!parsed.success) {
					logger.warn(`Agent received an invalid message: ${parsed.error.message}`);
					return;
				}

				const commandEffect = Effect.suspend(() => handleControllerCommand(commandContext, parsed.data));
				const handledCommand = commandEffect.pipe(
					Effect.catchCause((cause) =>
						Effect.sync(() => logger.error(`Failed to handle controller message: ${toMessage(cause)}`)),
					),
				);

				// Filesystem reads can wait on a mount; keep session control messages responsive.
				if (parsed.data.type === "filesystem.command") {
					yield* Effect.forkChild(handledCommand);
				} else {
					diagnostics.onProcessing(parsed.data.type);

					if (parsed.data.type === "heartbeat.ping") {
						diagnostics.onHeartbeatProcessed("ping", parsed.data.payload.sentAt);
					}

					yield* handledCommand.pipe(Effect.ensuring(Effect.sync(diagnostics.onProcessed)));
				}
			}),
		),
	);

	return {
		onOpen: () => {
			renewSilenceDeadline();

			void Effect.runPromise(
				send({
					type: "agent.ready",
					payload: {
						agentId: "",
						protocolVersion: AGENT_PROTOCOL_VERSION,
						hostname: resolveResticHostname(),
						platform: process.platform,
						capabilities,
					},
				}),
			).catch((error) => {
				logger.error(`Failed to send ready message: ${toMessage(error)}`);
			});
		},
		onMessage: (data) => {
			if (typeof data !== "string") {
				logger.warn("Agent received a non-text message");
				return;
			}

			renewSilenceDeadline();
			diagnostics.onReceived();

			void Effect.runPromise(Queue.offer(inboundQueue, data as ControllerWireMessage)).catch((error) => {
				logger.error(`Failed to queue inbound message: ${toMessage(error)}`);
			});
		},
		close: closeSession,
	};
};
