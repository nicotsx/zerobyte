import { logger, safeExec } from "@zerobyte/core/node";
import { Effect } from "effect";
import { z } from "zod";
import { RCLONE_CONFIG_FILE } from "../../../core/constants";

const remotes = z.array(z.object({ name: z.string(), type: z.string() }));

export const listRcloneRemotes = Effect.promise(async (signal) => {
	const result = await safeExec({
		command: "rclone",
		args: ["listremotes", "--json"],
		env: { RCLONE_CONFIG: RCLONE_CONFIG_FILE },
		signal,
		forceKillAfterMs: 1000,
	});

	if (result.exitCode !== 0) {
		if (!signal.aborted) logger.warn(`Failed to list rclone remotes (exit code ${result.exitCode})`);
		return [];
	}

	try {
		return remotes.parse(JSON.parse(result.stdout));
	} catch {
		logger.warn("Invalid response from rclone listremotes");
		return [];
	}
}).pipe(
	Effect.timeoutOrElse({
		duration: "10 seconds",
		orElse: () =>
			Effect.sync(() => {
				logger.warn("Timed out listing rclone remotes");
				return [];
			}),
	}),
);
