import { spawn, execFile, type ChildProcess, type ExecException, type ExecFileOptions } from "node:child_process";
import { existsSync } from "node:fs";
import { setPriority } from "node:os";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const ensureChildStopsOnAbort = (child: ChildProcess, signal: AbortSignal, graceMs: number) => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const onAbort = () => {
		timer = setTimeout(() => {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		}, graceMs);
	};

	if (signal.aborted) onAbort();
	else signal.addEventListener("abort", onAbort, { once: true });
	child.once("close", () => {
		signal.removeEventListener("abort", onAbort);
		clearTimeout(timer);
	});
};

type ExecProps = {
	command: string;
	forceKillAfterMs?: number;
	args?: string[];
	env?: NodeJS.ProcessEnv;
	input?: string | Uint8Array;
} & ExecFileOptions;

export const safeExec = async ({ command, args = [], env = {}, input, forceKillAfterMs, ...rest }: ExecProps) => {
	let closed: Promise<void> | undefined;

	try {
		const execution = promisify(execFile)(command, args, {
			env: { ...process.env, ...env },
			...rest,
			shell: false,
			encoding: "utf8",
		});

		if (rest.signal) {
			if (forceKillAfterMs !== undefined) ensureChildStopsOnAbort(execution.child, rest.signal, forceKillAfterMs);
			closed = new Promise<void>((resolve) => execution.child.once("close", () => resolve()));
		}

		if (input !== undefined) {
			execution.child.stdin?.on("error", () => {});
			execution.child.stdin?.end(input);
		}

		const { stdout, stderr } = await execution;

		return { exitCode: 0, stdout: stdout.toString(), stderr: stderr.toString(), timedOut: false };
	} catch (error) {
		if (rest.signal?.aborted) await closed;
		const execError = error as ExecException & { killed?: boolean };
		const timedOut = execError.killed === true && execError.code === null;

		return {
			exitCode: typeof execError.code === "number" ? execError.code : 1,
			stdout: execError.stdout?.toString() ?? "",
			stderr: timedOut
				? "Command timed out before completing"
				: execError.stderr?.toString() || execError.message || "",
			timedOut,
		};
	}
};

interface SafeSpawnParamsBase {
	inheritEnv?: boolean;
	/** Open descriptors mapped to child fds starting at 3. */
	extraFds?: number[];
	command: string;
	forceKillAfterMs?: number;
	args: string[];
	env?: NodeJS.ProcessEnv;
	signal?: AbortSignal;
	priority?: "background";
	onStderr?: (error: string) => void;
	onSpawn?: (child: ReturnType<typeof spawn>) => void;
}

export interface SafeSpawnParamsLines extends SafeSpawnParamsBase {
	stdoutMode?: "lines";
	onStdout?: (line: string) => void;
}

export interface SafeSpawnParamsRaw extends SafeSpawnParamsBase {
	stdoutMode: "raw";
	onStdout?: never;
}

export type SafeSpawnParams = SafeSpawnParamsLines | SafeSpawnParamsRaw;

export type SpawnResult = {
	exitCode: number;
	summary: string;
	error: string;
	stderr?: string;
};

const MAX_STDERR_LINES = 50;
const BACKGROUND_NICE_VALUE = 10;

const getBackgroundCommand = (command: string, args: string[]) => {
	const ionice = ["/bin/ionice", "/usr/bin/ionice"].find((path) => existsSync(path));

	if (ionice) {
		return {
			command: ionice,
			args: ["-t", "-c", "3", command, ...args],
		};
	}

	return { command, args };
};

const setBackgroundPriority = (pid: number | undefined) => {
	if (!pid) return;

	try {
		setPriority(pid, BACKGROUND_NICE_VALUE);
	} catch {
		// some oses can reject priority changes
	}
};

export function safeSpawn(params: SafeSpawnParamsLines): Promise<SpawnResult>;
export function safeSpawn(params: SafeSpawnParamsRaw): Promise<SpawnResult>;
export function safeSpawn(params: SafeSpawnParams): Promise<SpawnResult> {
	const { command, args, env = {}, signal, priority, onStderr, onSpawn } = params;
	const spawnCommand = priority === "background" ? getBackgroundCommand(command, args) : { command, args };
	const stdoutMode = params.stdoutMode ?? "lines";
	const onStdout = stdoutMode === "lines" ? params.onStdout : undefined;

	let lastStdout = "";
	let lastStderr = "";
	const stderrLines: string[] = [];

	return new Promise<SpawnResult>((resolve) => {
		let spawnError: Error | null = null;
		const child = spawn(spawnCommand.command, spawnCommand.args, {
			env: params.inheritEnv === false ? env : { ...process.env, ...env },
			shell: false,
			signal: signal,
			stdio: ["ignore", "pipe", "pipe", ...(params.extraFds ?? [])],
		});

		if (signal && params.forceKillAfterMs !== undefined)
			ensureChildStopsOnAbort(child, signal, params.forceKillAfterMs);

		if (priority === "background") {
			setBackgroundPriority(child.pid);
		}

		onSpawn?.(child);

		// Both streams are always piped, including when extra descriptors follow them.
		const stderr = child.stderr!;
		stderr.setEncoding("utf8");

		const rlErr = createInterface({ input: stderr });
		let rl: ReturnType<typeof createInterface> | undefined;

		if (stdoutMode === "lines") {
			const stdout = child.stdout!;
			stdout.setEncoding("utf8");

			rl = createInterface({ input: stdout });

			rl.on("line", (line) => {
				if (onStdout) onStdout(line);
				const trimmed = line.trim();
				if (trimmed.length > 0) {
					lastStdout = line;
				}
			});
		}

		rlErr.on("line", (line) => {
			if (onStderr) onStderr(line);
			stderrLines.push(line);
			if (stderrLines.length > MAX_STDERR_LINES) {
				stderrLines.shift();
			}
			const trimmed = line.trim();
			if (trimmed.length > 0) {
				lastStderr = line;
			}
		});

		child.on("error", (err) => {
			spawnError = err;
		});

		child.on("close", (code) => {
			rlErr.close();
			rl?.close();

			const exitCode = spawnError ? -1 : (code ?? -1);
			const error = spawnError?.message || lastStderr;

			resolve({
				exitCode,
				summary: lastStdout,
				error,
				stderr: stderrLines.join("\n"),
			});
		});
	});
}
