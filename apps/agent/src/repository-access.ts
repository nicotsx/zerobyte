import { isSharedRepositoryBackend } from "@zerobyte/contracts/backup-context";
import { isRemoteMirrorCommand, resticDiagnostic, type ResticCommand } from "@zerobyte/contracts/agent-protocol";
import { isResticError, type RepositoryConfig } from "@zerobyte/core/restic";
import { toMessage } from "@zerobyte/core/utils";
import { resolveRepositoryConfig, type TrustedRootRegistry } from "./trusted-roots";

export type RepositoryAccess = {
	resolveBackup: typeof resolveRepositoryConfig;
	resolveCommand: (
		roots: TrustedRootRegistry,
		source: RepositoryConfig,
		command: ResticCommand,
	) => Promise<RepositoryConfig>;
	diagnostic: (error: unknown) => string | undefined;
};

export const builtinRepositories: RepositoryAccess = {
	async resolveBackup(roots, source) {
		if (source.backend !== "local" || source.trustedRootId === undefined) return source;
		return resolveRepositoryConfig(roots, source);
	},
	async resolveCommand(_roots, source) {
		if (source.backend === "local" && source.trustedRootId !== undefined)
			throw new Error("Expected a built-in repository");
		return source;
	},
	diagnostic: (error) => resticDiagnostic(isResticError(error) ? error.details : toMessage(error)),
};

export const remoteRepositories: RepositoryAccess = {
	resolveBackup: resolveRepositoryConfig,
	async resolveCommand(roots, source, command) {
		if (source.backend !== "local" && !isSharedRepositoryBackend(source.backend))
			throw new Error("Expected an agent repository");
		if (command.name === "restic.copy" && !isRemoteMirrorCommand(command))
			throw new Error("Unsupported mirror destination or options");
		return resolveRepositoryConfig(roots, source);
	},
	diagnostic: () => undefined,
};
