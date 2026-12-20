import { logger } from "@zerobyte/core/node";
import { toMessage } from "~/server/utils/errors";
import type { ParsedTask, TaskResult } from "~/schemas/tasks";
import { TaskTransitionConflictError, taskStore } from "./tasks.store";

export class TaskCancelledError<TResult extends TaskResult = TaskResult> extends Error {
	readonly name = "TaskCancelledError";
	readonly result: TResult | null;

	constructor(message: string, result: TResult | null = null) {
		super(message);
		this.result = result;
	}
}

export class TaskFailedError extends Error {
	readonly name = "TaskFailedError";
}

type TaskLifecycleOptions<TResult extends TaskResult> = {
	taskId: string;
	label: string;
	cancellable?: boolean;
	shutdownSignal?: AbortSignal;
	onStarted?: (task: ParsedTask) => void | Promise<void>;
	onSucceeded?: (task: ParsedTask, result: TResult) => void | Promise<void>;
	beforeFail?: (errorMessage: string) => void | Promise<void>;
	beforeCancel?: (errorMessage: string, result: TResult | null) => void | Promise<void>;
} & (
	| {
			withResources?: (signal: AbortSignal, run: () => Promise<void>) => Promise<void>;
			run: (signal: AbortSignal) => Promise<TResult>;
	  }
	| { runQueued: (signal: AbortSignal, start: () => Promise<void>) => Promise<TResult> }
);

const TASK_CANCELLED_ERROR = "Task was cancelled by the user";

type TaskExecution = {
	cancel: () => void;
	cancellable: boolean;
};

const taskExecutions = new Map<string, TaskExecution>();
const deferredTerminalEvent = { emitHistoryChanged: false };

const logTransitionConflict = (label: string, taskId: string, error: TaskTransitionConflictError) => {
	const currentStatus = error.currentTask?.status ?? "missing";
	logger.info(`Stopped ${label} ${taskId}; task is already ${currentStatus}`);
};

export const registerTaskExecution = (taskId: string, cancel: () => void, cancellable: boolean) => {
	const execution = { cancel, cancellable };
	taskExecutions.set(taskId, execution);

	return () => {
		if (taskExecutions.get(taskId) === execution) {
			taskExecutions.delete(taskId);
		}
	};
};

const failTask = async <TResult extends TaskResult>(options: TaskLifecycleOptions<TResult>, errorMessage: string) => {
	let failedTask: ParsedTask;
	try {
		failedTask = taskStore.fail(options.taskId, errorMessage, deferredTerminalEvent);
	} catch (error) {
		if (error instanceof TaskTransitionConflictError) {
			logTransitionConflict(options.label, options.taskId, error);
			return null;
		}

		logger.warn(`Failed to fail ${options.label} ${options.taskId}: ${toMessage(error)}`);
		return null;
	}

	try {
		await options.beforeFail?.(errorMessage);
	} catch (error) {
		logger.warn(`Failed to handle failed ${options.label} ${options.taskId}: ${toMessage(error)}`);
	}

	taskStore.publishHistoryChanged(failedTask);
	return failedTask;
};

const cancelTask = async <TResult extends TaskResult>(
	options: TaskLifecycleOptions<TResult>,
	errorMessage: string,
	result: TResult | null,
) => {
	let cancelledTask: ParsedTask;
	try {
		cancelledTask = taskStore.cancel(options.taskId, errorMessage, result, deferredTerminalEvent);
	} catch (error) {
		if (error instanceof TaskTransitionConflictError) {
			logTransitionConflict(options.label, options.taskId, error);
			return null;
		}

		logger.warn(`Failed to cancel ${options.label} ${options.taskId}: ${toMessage(error)}`);
		return null;
	}

	try {
		await options.beforeCancel?.(errorMessage, result);
	} catch (error) {
		logger.warn(`Failed to handle cancelled ${options.label} ${options.taskId}: ${toMessage(error)}`);
	}

	taskStore.publishHistoryChanged(cancelledTask);
	return cancelledTask;
};

const isTaskCancelledError = (error: unknown): error is TaskCancelledError => {
	return error instanceof TaskCancelledError;
};

const isTaskFailedError = (error: unknown): error is TaskFailedError => {
	return error instanceof TaskFailedError;
};

const isAbortError = (error: unknown) => {
	if (isTaskCancelledError(error)) {
		return true;
	}

	if (error instanceof DOMException && error.name === "AbortError") {
		return true;
	}

	return error instanceof Error && error.name === "AbortError";
};

export const requestTaskCancel = (taskId: string) => {
	const execution = taskExecutions.get(taskId);
	if (execution && !execution.cancellable) {
		return false;
	}

	try {
		taskStore.requestCancel(taskId);
		if (!execution) {
			taskStore.cancel(taskId, TASK_CANCELLED_ERROR);
			return true;
		}
	} catch {
		return false;
	}

	execution.cancel();
	return true;
};

export const runTaskLifecycle = async <TResult extends TaskResult>(options: TaskLifecycleOptions<TResult>) => {
	const cancellation = new AbortController();
	const signal = options.shutdownSignal
		? AbortSignal.any([cancellation.signal, options.shutdownSignal])
		: cancellation.signal;
	const cancellable = options.cancellable === true;
	const cancelExecution = () => cancellation.abort(new TaskCancelledError(TASK_CANCELLED_ERROR));
	const unregisterExecution = registerTaskExecution(options.taskId, cancelExecution, cancellable);

	const handleError = async (error: unknown) => {
		if (error instanceof TaskTransitionConflictError) {
			logTransitionConflict(options.label, options.taskId, error);
			return;
		}

		if (isTaskFailedError(error)) {
			await failTask(options, toMessage(error));
			return;
		}

		if (options.shutdownSignal?.aborted && !cancellation.signal.aborted) return;

		if (signal.aborted || isAbortError(error)) {
			const reason = options.shutdownSignal?.aborted ? cancellation.signal.reason : error;
			const cancelledError = isTaskCancelledError(reason) ? reason : null;
			const errorMessage = cancelledError?.message || toMessage(error) || "Task was cancelled";
			const result = (cancelledError?.result as TResult | null) ?? null;
			await cancelTask(options, errorMessage, result);
			return;
		}

		await failTask(options, toMessage(error));
	};

	const start = async () => {
		signal.throwIfAborted();
		const startedTask = taskStore.markRunning(options.taskId);
		await options.onStarted?.(startedTask);

		if (startedTask.cancellationRequested) cancelExecution();
	};

	const run = async () => {
		try {
			let result: TResult;
			if ("runQueued" in options) {
				result = await options.runQueued(signal, start);
			} else {
				await start();
				result = await options.run(signal);
			}

			const completedTask = taskStore.complete(options.taskId, result, deferredTerminalEvent);
			try {
				await options.onSucceeded?.(completedTask, result);
			} catch (error) {
				logger.warn(`Failed to handle successful ${options.label} ${options.taskId}: ${toMessage(error)}`);
			}
			taskStore.publishHistoryChanged(completedTask);
		} catch (error) {
			await handleError(error);
		}
	};

	try {
		if ("withResources" in options && options.withResources) {
			await options.withResources(signal, run);
		} else {
			await run();
		}
	} catch (error) {
		await handleError(error);
	} finally {
		unregisterExecution();
	}
};
