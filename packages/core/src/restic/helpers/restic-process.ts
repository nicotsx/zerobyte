import type { ResticDeps } from "../types";

export const resticProcess = (deps: ResticDeps) => ({
	command: deps.resticCommand ?? "restic",
	forceKillAfterMs: 5_000,
});
