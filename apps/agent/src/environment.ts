import { tmpdir } from "node:os";
import { dirname } from "node:path";
import type { AgentCapabilities } from "@zerobyte/contracts/agent-protocol";
import type { ControllerCommandContext } from "./context";
import { builtinRepositories, remoteRepositories } from "./repository-access";
import { getResticPaths } from "./restic/deps";
import { getRestoreSandbox } from "./restic/restore-sandbox";
import { nativeRestoreTarget, sandboxRestoreTarget } from "./restic/restore-target";
import {
	createTrustedRootRegistry,
	createBuiltinRootRegistry,
	getTrustedRootDescriptors,
	type TrustedRootRegistry,
} from "./trusted-roots";
import type { UpdateJobs } from "./update-jobs";

type SessionOptions = {
	trustedRoots: TrustedRootRegistry;
	excludedPaths?: string[];
	bubblewrapCommand?: string;
	updateJobs?: UpdateJobs;
};

export type AgentEnvironment = {
	createRoots: typeof createTrustedRootRegistry;
	configure: (options: SessionOptions) => {
		paths: ReturnType<typeof getResticPaths>;
		capabilities: Partial<AgentCapabilities>;
		commands: Pick<ControllerCommandContext, "repositories" | "resolveRestoreTarget" | "protectedPaths">;
	};
};

export const builtinAgent: AgentEnvironment = {
	createRoots: createBuiltinRootRegistry,
	configure: ({ excludedPaths }) => ({
		paths: getResticPaths(excludedPaths, "/var/lib/zerobyte"),
		capabilities: { restore: true },
		commands: { repositories: builtinRepositories, resolveRestoreTarget: nativeRestoreTarget },
	}),
};

export const remoteAgent: AgentEnvironment = {
	createRoots: createTrustedRootRegistry,
	configure: ({ trustedRoots, excludedPaths, bubblewrapCommand, updateJobs }) => {
		const paths = getResticPaths(excludedPaths);
		const roots = getTrustedRootDescriptors(trustedRoots);
		const probe = roots.some((root) => root.canRestore) ? getRestoreSandbox(bubblewrapCommand) : undefined;
		const sandbox = probe?.kind === "unavailable" ? undefined : probe;
		const capabilities: Partial<AgentCapabilities> = {
			restoreSandboxIssue: probe?.kind === "unavailable" ? probe.issue : undefined,
			restore: !!sandbox,
			restoreSandbox: sandbox?.kind,
			checkRestore: sandbox ? true : undefined,
			repositoryMirror: roots.some((root) => root.canStoreRepository) ? true : undefined,
			selfUpdate: updateJobs ? "systemd" : undefined,
		};
		const commands: Pick<ControllerCommandContext, "repositories" | "resolveRestoreTarget" | "protectedPaths"> = {
			repositories: remoteRepositories,
		};
		if (sandbox) {
			const protectedPaths = [
				tmpdir(),
				dirname(paths.resticPassFile),
				...paths.defaultExcludes,
				...[...trustedRoots.values()]
					.filter((root) => root.descriptor.canStoreRepository)
					.map((root) => root.canonicalPath),
			];
			commands.protectedPaths = protectedPaths;
			commands.resolveRestoreTarget = sandboxRestoreTarget(trustedRoots, sandbox, protectedPaths);
		}
		return { paths, capabilities, commands };
	},
};
