import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { BackendConfig } from "@zerobyte/contracts/volumes";
import { toMessage } from "@zerobyte/core/utils";
import { Data, Effect } from "effect";
import { createVolumeBackend } from ".";
import { isNodeJSErrnoException } from "./fs";

class TempDirError extends Data.TaggedError("TempDirError")<{
	cause: unknown;
}> {}

class MountError extends Data.TaggedError("MountError")<{
	cause: unknown;
}> {}

const createTempDir = Effect.acquireRelease(
	Effect.tryPromise({
		try: () => fs.mkdtemp(path.join(os.tmpdir(), "zerobyte-test-")),
		catch: (cause) => new TempDirError({ cause }),
	}),
	(tempDir) =>
		Effect.promise(async () => {
			// A failed unmount can leave remote files visible here. Never traverse the directory.
			try {
				await fs.rmdir(tempDir);
			} catch (error) {
				if (!isNodeJSErrnoException(error) || error.code !== "ENOENT") throw error;
			}
		}),
);

export const testVolumeConnection = (backendConfig: BackendConfig) =>
	Effect.scoped(
		Effect.gen(function* () {
			const tempDir = yield* createTempDir;
			const backend = createVolumeBackend(backendConfig, tempDir);
			const mount = yield* Effect.tryPromise({
				try: () => backend.mount(),
				catch: (cause) => new MountError({ cause }),
			}).pipe(Effect.result);

			const unmount = yield* Effect.tryPromise({
				try: () => backend.unmount(),
				catch: (cause) => new MountError({ cause }),
			});
			const result = yield* Effect.fromResult(mount);
			const error = result.error ?? unmount.error;
			return { success: !error, message: error ? toMessage(error) : "Connection successful" };
		}),
	);
