import { isSharedRepositoryBackend } from "@zerobyte/contracts/backup-context";
import {
	isRemoteMirrorCommand,
	type AgentCapabilities,
	type ResticCommandPayload,
} from "@zerobyte/contracts/agent-protocol";
import { trustedRootAllows, type TrustedRootPurpose } from "@zerobyte/contracts/volumes";

export const allowsRoot = (capabilities: AgentCapabilities, rootId: string, purpose: TrustedRootPurpose) =>
	capabilities.trustedRoots?.some((root) => root.id === rootId && trustedRootAllows(root, purpose)) === true;

export const allowsRemoteRestic = (
	capabilities: AgentCapabilities,
	security: "secure" | "insecure" | null | undefined,
	backend: ResticCommandPayload["repositoryConfig"]["backend"],
	command?: ResticCommandPayload["command"],
) => {
	if (command?.name === "restic.copy" && !isRemoteMirrorCommand(command)) return false;
	if (backend === "local") {
		if (command?.name !== "restic.copy") return true;
		return security === "secure" && capabilities.repositoryMirror === true;
	}
	if (!isSharedRepositoryBackend(backend)) return false;
	return security === "secure" && capabilities.networkRepositories === true;
};

export const allowsRepository = (
	kind: "local" | "remote",
	capabilities: AgentCapabilities,
	config: ResticCommandPayload["repositoryConfig"],
) => {
	if (config.backend !== "local") return kind === "local" || config.backend !== "rclone";
	if (kind === "local") return config.trustedRootId === undefined;
	return config.trustedRootId !== undefined && allowsRoot(capabilities, config.trustedRootId, "repository");
};

export const restoreRoots = (capabilities: AgentCapabilities) =>
	capabilities.trustedRoots?.filter((root) => root.canRestore) ?? [];

export const allowsRestore = (kind: "local" | "remote", capabilities: AgentCapabilities, rootId?: string) => {
	if (!capabilities.restore) return false;
	if (kind === "local") return true;
	return (
		capabilities.restoreSandbox !== undefined &&
		restoreRoots(capabilities).some((root) => rootId === undefined || root.id === rootId)
	);
};
