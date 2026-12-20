import { Data, Deferred, Effect } from "effect";
import { failOnAbort, logger } from "@zerobyte/core/node";
import {
	decodeResticFailure,
	type ControllerMessage,
	type ResticCommandPayload,
	type ResticCommandResponsePayload,
} from "@zerobyte/contracts/agent-protocol";

const MAX_RESULT_LENGTH = 64 * 1024 * 1024;

export type ResticCommandRequest = Omit<ResticCommandPayload, "commandId"> & {
	onMessage?: (message: string) => void;
	signal?: AbortSignal;
};

export class AgentSessionClosed extends Data.TaggedError("AgentSessionClosed")<{ message: string }> {}

type PendingCommand = {
	name: string;
	onMessage?: (message: string) => void;
	result: Deferred.Deferred<unknown, Error>;
	chunks: string[];
	length: number;
	processExited: boolean;
};

type Send = (message: ControllerMessage) => Effect.Effect<boolean, Error>;

export const createResticCommands = (send: Send, retireWorker?: Effect.Effect<void>) => {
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

			command.processExited = true;
			if (payload.status === "error") {
				return yield* Deferred.fail(command.result, decodeResticFailure(payload, retireWorker !== undefined));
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

	const finish = (commandId: string, command: PendingCommand) =>
		Effect.gen(function* () {
			if (!(yield* Deferred.isDone(command.result))) {
				const sent = yield* send({ type: "restic.cancel", payload: { commandId } }).pipe(
					Effect.interruptible,
					Effect.catch(() => Effect.succeed(false)),
					Effect.timeoutOrElse({ duration: "1 second", orElse: () => Effect.succeed(false) }),
				);
				if (sent && retireWorker && !command.processExited) {
					yield* Deferred.await(command.result).pipe(
						Effect.ignore,
						Effect.interruptible,
						Effect.timeoutOption("10 seconds"),
					);
				}
			}

			if (retireWorker && !command.processExited) {
				yield* logger.effect.warn(
					`Retiring the built-in worker after unconfirmed ${command.name} cancellation`,
				);
				yield* retireWorker;
			}
		});

	const run = ({ signal, onMessage, ...request }: ResticCommandRequest) =>
		Effect.gen(function* () {
			const commandId = Bun.randomUUIDv7();
			const { name } = request.command;
			const result = yield* Deferred.make<unknown, Error>();
			const command: PendingCommand = {
				name,
				result,
				chunks: [],
				length: 0,
				processExited: false,
				onMessage: name === "restic.builtinCopy" ? onMessage : undefined,
			};
			pending.set(commandId, command);

			const dispatch = send({ type: "restic.command", payload: { ...request, commandId } }).pipe(
				Effect.filterOrFail(
					Boolean,
					() =>
						new AgentSessionClosed({
							message: `Agent session closed before restic command ${name} could be sent`,
						}),
				),
			);
			const operation = Effect.acquireUseRelease(
				dispatch,
				() => Deferred.await(result),
				() => finish(commandId, command),
			).pipe(
				Effect.raceFirst(failOnAbort(signal, `Restic command ${name} was cancelled`)),
				Effect.ensuring(Effect.sync(() => pending.delete(commandId))),
			);

			if (name !== "restic.snapshots" && name !== "restic.ls") return yield* operation;
			return yield* operation.pipe(
				Effect.timeoutOrElse({
					duration: "5 minutes",
					orElse: () => Effect.fail(new Error(`Restic command ${name} timed out`)),
				}),
			);
		});

	const close = Effect.gen(function* () {
		for (const command of pending.values()) {
			yield* Deferred.fail(
				command.result,
				new AgentSessionClosed({
					message: `Agent session closed before restic command ${command.name} completed`,
				}),
			);
		}
	});

	return {
		run,
		receive,
		close,
		get size() {
			return pending.size;
		},
	};
};
