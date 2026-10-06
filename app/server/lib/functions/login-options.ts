import { createServerFn } from "@tanstack/react-start";
import { hasActivePasskeyUser, isPasswordAuthSupported } from "~/server/modules/auth/helpers";
import { systemService } from "~/server/modules/system/system.service";
import { enabledSocialProviders } from "~/server/lib/auth/social-providers";

export const getLoginOptions = createServerFn({ method: "GET" }).handler(async () => ({
	hasPasskeySignIn: await hasActivePasskeyUser(),
	passwordLoginEnabled: isPasswordAuthSupported() && !(await systemService.isPasswordLoginDisabled()),
	socialProviders: enabledSocialProviders(),
}));
