import { Effect } from "effect";

export const failOnAbort = (signal: AbortSignal | undefined, message: string) => {
	if (!signal) return Effect.never;
	return Effect.callback<never, Error>((resume) => {
		const onAbort = () => resume(Effect.fail(new Error(message)));
		if (signal.aborted) return onAbort();
		signal.addEventListener("abort", onAbort, { once: true });
		return Effect.sync(() => signal.removeEventListener("abort", onAbort));
	});
};
