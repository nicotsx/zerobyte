import { Data, Deferred, Effect } from "effect";
import { failOnAbort, logger } from "@zerobyte/core/node";
import {
	decodeResticFailure,
	type ControllerMessage,
	type ResticCommandPayload,
	type ResticCommandResponsePayload,
} from "@zerobyte/contracts/agent-protocol";

const MAX_RESULT_LENGTH = 64 * 1024 * 1024;

export type ResticCommandRequest = Omit<ResticCommandPayload, "commandId" | "reportProgress"> & {
	onMessage?: (message: string) => void;
	signal?: AbortSignal;
};

export class ResticNotDispatched extends Data.TaggedError("ResticNotDispatched")<{ message: string }> {}

export class AgentSessionClosed extends Data.TaggedError("AgentSessionClosed")<{ message: string }> {}

type PendingCommand = {
	name: string;
	readOnly: boolean;
	onMessage?: (message: string) => void;
	result: Deferred.Deferred<unknown, Error>;
	chunks: string[];
	length: number;
};

type Send = (message: ControllerMessage) => Effect.Effect<boolean, Error>;

const decodeRemoteFailure: typeof decodeResticFailure = ({ error, resticExitCode }) =>
	decodeResticFailure({ error, resticExitCode });
export const createResticCommands = (send: Send, decodeFailure = decodeRemoteFailure) => {
	const pending = new Map<string, PendingCommand>();

	const receive = (payload: ResticCommandResponsePayload) =>
		Effect.gen(function* () {
			const { commandId } = payload;
			const command = pending.get(commandId);
			if (!command) return yield* logger.effect.warn(`Received response for unknown restic command ${commandId}`);

			if (payload.status === "progress") {
				return yield* Effect.try(() => command.onMessage?.(payload.message)).pipe(
					Effect.catch(() => logger.effect.warn("Failed to report mirror progress")),
				);
			}

			if (payload.status === "error") {
				return yield* Deferred.fail(command.result, decodeFailure(payload));
			}

			command.length += payload.data.length;
			if (command.length > MAX_RESULT_LENGTH) {
				yield* Deferred.fail(
					command.result,
					new Error(`Restic command ${command.name} returned more than ${MAX_RESULT_LENGTH} characters`),
				);
				if (payload.status === "chunk") yield* send({ type: "restic.cancel", payload: { commandId } });
				return;
			}

			command.chunks.push(payload.data);
			if (payload.status === "chunk") {
				return yield* send({ type: "restic.resultAck", payload: { commandId } });
			}

			return yield* Deferred.complete(
				command.result,
				Effect.try({
					try: () => JSON.parse(command.chunks.join("")) as unknown,
					catch: () => new Error(`Restic command ${command.name} returned an invalid result`),
				}),
			);
		});

	const cancel = (commandId: string, command: PendingCommand) =>
		Effect.gen(function* () {
			if (yield* Deferred.isDone(command.result)) return;

			const sent = yield* send({ type: "restic.cancel", payload: { commandId } }).pipe(
				Effect.interruptible,
				Effect.catch(() => Effect.succeed(false)),
				Effect.timeoutOrElse({ duration: "1 second", orElse: () => Effect.succeed(false) }),
			);
			if (command.readOnly) return;
			if (sent) {
				yield* Deferred.await(command.result).pipe(
					Effect.ignore,
					Effect.interruptible,
					Effect.timeoutOption("10 seconds"),
				);
			}
			if (!(yield* Deferred.isDone(command.result))) {
				yield* logger.effect.warn(`Agent did not confirm cancellation of ${command.name} (${commandId})`);
			}
		});

	const run = ({ signal, onMessage, ...request }: ResticCommandRequest) =>
		Effect.gen(function* () {
			const commandId = Bun.randomUUIDv7();
			const { name } = request.command;
			const browse = name === "restic.snapshots" || name === "restic.ls";
			const readOnly =
				browse || name === "restic.stats" || (name === "restic.forget" && request.command.dryRun === true);
			const result = yield* Deferred.make<unknown, Error>();
			const command: PendingCommand = {
				name,
				readOnly,
				result,
				chunks: [],
				length: 0,
				onMessage: name === "restic.copy" ? onMessage : undefined,
			};
			pending.set(commandId, command);

			const dispatch = send({
				type: "restic.command",
				payload: { ...request, commandId, reportProgress: command.onMessage ? true : undefined },
			}).pipe(
				Effect.filterOrFail(
					Boolean,
					() =>
						new ResticNotDispatched({
							message: `Agent session closed before restic command ${name} could be sent`,
						}),
				),
			);
			const operation = Effect.acquireUseRelease(
				Effect.interruptible(dispatch),
				() => Deferred.await(result),
				() => cancel(commandId, command),
			).pipe(
				Effect.raceFirst(failOnAbort(signal, `Restic command ${name} was cancelled`)),
				Effect.ensuring(Effect.sync(() => pending.delete(commandId))),
			);

			if (!browse) return yield* operation;
			return yield* operation.pipe(
				Effect.timeoutOrElse({
					duration: "5 minutes",
					orElse: () => Effect.fail(new Error(`Restic command ${name} timed out`)),
				}),
			);
		});

	const close = Effect.gen(function* () {
		for (const [commandId, command] of pending) {
			const failed = yield* Deferred.fail(
				command.result,
				new AgentSessionClosed({
					message: `Agent session closed before restic command ${command.name} completed`,
				}),
			);
			if (failed && !command.readOnly) {
				yield* logger.effect.warn(`Connection closed before confirming ${command.name} (${commandId})`);
			}
		}
	});

	return {
		run,
		receive,
		close,
		cancelWrites: Effect.suspend(() =>
			Effect.forEach(
				[...pending].filter(([, command]) => !command.readOnly),
				([id, command]) => cancel(id, command),
				{ concurrency: "unbounded", discard: true },
			),
		),
		get size() {
			return pending.size;
		},
	};
};
