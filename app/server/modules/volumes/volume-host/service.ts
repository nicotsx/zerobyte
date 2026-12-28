import type { BackendConfig, FilesystemSource } from "@zerobyte/contracts/volumes";
import { Context } from "effect";
import { BadRequestError } from "http-errors-enhanced";
import type { Volume } from "../../../db/schema";
import { getExecutionPlanner } from "../../../execution/planner";
import { requirePlan } from "../../../execution/require-plan";
import { currentApplicationContext } from "../../../runtime/application-context";
import type { VolumeBackend, VolumeBackendResult } from "./types";

type ManagedVolume = Extract<Volume, { sourceKind: "managed" }>;

export class VolumeHost extends Context.Service<
	VolumeHost,
	{
		volumePath: (volume: Pick<ManagedVolume, "shortId" | "config">) => string;
		executionSource: (volume: ManagedVolume) => FilesystemSource;
		restoreTarget: (path?: string) => string;
		run: (volume: ManagedVolume, operation: keyof VolumeBackend) => Promise<VolumeBackendResult>;
		testConnection: (config: BackendConfig) => Promise<{ success: boolean; message: string }>;
		cleanupDanglingMounts: (signal?: AbortSignal) => Promise<void>;
		drainMountChanges: () => Promise<void>;
	}
>()("zerobyte/VolumeHost") {}

export const getVolumeHost = () => {
	const host = Context.getOrUndefined(currentApplicationContext(), VolumeHost);
	if (!host) throw new Error("Volume host is unavailable");
	return host;
};

export const runVolumeBackendOperation = (volume: Volume, operation: keyof VolumeBackend) => {
	if (volume.sourceKind !== "managed")
		throw new BadRequestError("Trusted filesystem sources do not support mount operations");
	requirePlan(getExecutionPlanner().volumeHost(volume));

	return getVolumeHost().run(volume, operation);
};
