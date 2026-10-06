import type { AuthMiddlewareContext } from "~/server/lib/auth";
import { logger } from "@zerobyte/core/node";
import { ForbiddenError } from "http-errors-enhanced";
import { systemService } from "~/server/modules/system/system.service";

export const ensureOnlyOneUser = async (ctx: AuthMiddlewareContext) => {
	const { path } = ctx;

	if (path !== "/sign-up/email") {
		return;
	}

	if (!(await systemService.canRegisterPublicUser())) {
		logger.info("User registration attempt blocked: registrations are not enabled.");
		throw new ForbiddenError(
			"User registrations are currently disabled. Please contact an administrator for access.",
		);
	}
};
