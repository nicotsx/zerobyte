import { ForbiddenError, UnauthorizedError } from "http-errors-enhanced";
import { evaluatePermission } from "~/lib/permission-policy";
import type { db } from "~/server/db/db";
import { getInstanceFeatures } from "~/server/lib/permission-service";
import { getCurrentAuthorizationMembership, type AuthorizationGrant } from "../auth/authorization-grant";

export const assertCanManageAgents = (grant: AuthorizationGrant, tx: Pick<typeof db, "query">) => {
	const membership = getCurrentAuthorizationMembership(grant, tx);
	if (!membership) throw new UnauthorizedError("Invalid or expired session");

	const permission = evaluatePermission("agents.manage", {
		orgRole: membership.role,
		authSource: grant.kind === "api-key" ? "api-key" : grant.authSource,
		features: getInstanceFeatures(),
	});
	if (!permission.allowed) throw new ForbiddenError("Forbidden");
};
