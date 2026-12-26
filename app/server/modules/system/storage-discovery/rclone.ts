import { logger, safeExec } from "@zerobyte/core/node";
import { Effect } from "effect";
import { z } from "zod";
import { RCLONE_CONFIG_FILE } from "../../../core/constants";

const remotes = z.array(z.object({ name: z.string(), type: z.string() }));

export const listRcloneRemotes = Effect.gen(function* () {
	const result = yield* Effect.promise((signal) =>
		safeExec({
			command: "rclone",
			args: ["listremotes", "--json"],
			env: { RCLONE_CONFIG: RCLONE_CONFIG_FILE },
			signal,
			forceKillAfterMs: 1000,
		}),
	);

	if (result.exitCode !== 0) {
		return yield* Effect.fail(new Error(`Failed to list rclone remotes (exit code ${result.exitCode})`));
	}

	return yield* Effect.try({
		try: () => remotes.parse(JSON.parse(result.stdout)),
		catch: () => new Error("Invalid response from rclone listremotes"),
	});
}).pipe(
	Effect.timeoutOrElse({
		duration: "10 seconds",
		orElse: () => Effect.fail(new Error("Timed out listing rclone remotes")),
	}),
	Effect.tapError((error) => Effect.sync(() => logger.warn(error.message))),
);
