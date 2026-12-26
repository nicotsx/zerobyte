import {
	normalizeTrustedSourceRelativePath,
	trustedRootAllows,
	type SourceMachine,
	type TrustedRootPurpose,
} from "@zerobyte/contracts/volumes";
import { BadRequestError, NotFoundError, ServiceUnavailableError } from "http-errors-enhanced";
import { getSafeMachinePresentationLabel } from "~/lib/safe-presentation-label";
import { toMessage } from "../../utils/errors";
import { db } from "~/server/db/db";
import { getExecutionPlanner } from "~/server/execution/planner";
import { requirePlan } from "~/server/execution/require-plan";
import { LOCAL_AGENT_ID } from "../agents/constants";
import { serverHasRuntimeFeature } from "~/server/lib/permission-service";
import { presentAgentCapabilities } from "../agents/agent-capability-presentation";

export const listSourceMachines = async (organizationId: string): Promise<SourceMachine[]> => {
	if (!serverHasRuntimeFeature("remoteAgents"))
		throw new ServiceUnavailableError("Remote agents are disabled on this instance.");

	const agents = await db.query.agentsTable.findMany({
		where: { AND: [{ organizationId: { eq: organizationId } }, { kind: { eq: "remote" } }] },
		orderBy: { createdAt: "asc" },
	});

	return agents.map((agent) => ({
		id: agent.id,
		name: getSafeMachinePresentationLabel(agent.name).slice(0, 100),
		status: agent.status,
		lastSeenAt: agent.lastSeenAt,
		revokedAt: agent.revokedAt,
		pendingEnrollment: agent.enrollmentExpiresAt !== null,
		trustedRoots: presentAgentCapabilities(agent.capabilities).trustedRoots,
	}));
};

export const normalizeRelativePath = (rawPath: string) => {
	try {
		return normalizeTrustedSourceRelativePath(rawPath);
	} catch (error) {
		throw new BadRequestError(toMessage(error));
	}
};

const purposeRejections: Record<TrustedRootPurpose, string> = {
	backup: "Trusted root does not allow backups",
	repository:
		'This location does not allow repositories ("allowRepository": true in ZEROBYTE_AGENT_ROOTS on the machine)',
	browse: "Trusted root does not allow backups or repositories",
};

export const validateTrustedRoot = async (
	agentId: string,
	rootId: string | undefined,
	organizationId: string,
	purpose: TrustedRootPurpose = "backup",
) => {
	const local = agentId === LOCAL_AGENT_ID;
	if (!local && !serverHasRuntimeFeature("remoteAgents"))
		throw new ServiceUnavailableError("Remote agents are disabled on this instance.");

	requirePlan(getExecutionPlanner().filesystem(organizationId, agentId));
	const agent = await db.query.agentsTable.findFirst({
		where: local
			? { id: LOCAL_AGENT_ID, kind: "local", organizationId: { isNull: true } }
			: { id: agentId, kind: "remote", organizationId },
		columns: { revokedAt: true, capabilities: true },
	});

	const machine = purpose === "repository" ? "Machine" : "Source machine";
	if (!agent) throw new NotFoundError(`${machine} not found`);
	if (agent.revokedAt !== null) throw new BadRequestError(`${machine} is revoked`);
	if (rootId === undefined) throw new BadRequestError("Choose a location on the machine that allows repositories.");

	const root = agent.capabilities.trustedRoots?.find((candidate) => candidate.id === rootId);
	if (!root) {
		throw new BadRequestError(
			purpose === "repository"
				? `Location "${rootId}" is not advertised by the machine`
				: `Trusted root "${rootId}" is not advertised by the source machine`,
		);
	}
	if (!trustedRootAllows(root, purpose)) throw new BadRequestError(purposeRejections[purpose]);

	return root;
};
