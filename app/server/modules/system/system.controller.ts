import { assertSharedOperationAllowed } from "~/server/lib/shared-instance-policy";
import { Hono } from "hono";
import { validator } from "hono-openapi";
import {
	enrollRecoveryPasswordBodySchema,
	enrollRecoveryPasswordDto,
	downloadResticPasswordBodySchema,
	downloadResticPasswordDto,
	exportConfigBodySchema,
	exportConfigDto,
	getUpdatesDto,
	systemInfoDto,
	type SystemInfoDto,
	type UpdateInfoDto,
	importConfigBodySchema,
	importConfigDto,
	type ImportConfigResponseDto,
	setRegistrationStatusDto,
	getRegistrationStatusDto,
	registrationStatusBody,
	type RegistrationStatusDto,
	getPasswordLoginStatusDto,
	setPasswordLoginStatusDto,
	passwordLoginStatusBody,
	type PasswordLoginStatusDto,
	getDevPanelDto,
	type DevPanelDto,
} from "./system.dto";
import { systemService } from "./system.service";
import {
	isTrustedSessionOrigin,
	requireAuth,
	requireBrowserSession,
	requireOrgAdmin,
	requirePermission,
} from "../auth/auth.middleware";
import { auth } from "~/server/lib/auth";
import { getRecoveryPasswordProviders } from "~/server/lib/auth/instance-sso";
import { db } from "../../db/db";
import { organization, usersTable } from "../../db/schema";
import { eq } from "drizzle-orm";
import { InternalServerError } from "http-errors-enhanced";
import { userHasPassword, verifyUserPassword } from "../auth/helpers";
import { cryptoUtils } from "../../utils/crypto";
import { getOrganizationId } from "~/server/core/request-context";
import {
	createPassphraseProtectedOrganizationConfigExport,
	OrganizationResticPasswordNotFoundError,
	importConfig,
} from "./config-transfer";

const verifyRecoveryKeyPassword = async (userId: string, password: string, authSource: string) => {
	if (authSource === "desktop-session") {
		return null;
	}

	const hasPassword = await userHasPassword(userId);
	if (!hasPassword) {
		return { message: "A local password is required to download the recovery key", status: 403 as const };
	}

	const isPasswordValid = await verifyUserPassword({ password, userId });
	if (!isPasswordValid) {
		return { message: "Invalid password", status: 401 as const };
	}

	return null;
};

const recordRecoveryKeyExport = (organizationId: string, userId: string) => {
	const recoveryKeyExportedAt = new Date();
	db.transaction((tx) => {
		tx.update(organization).set({ recoveryKeyExportedAt }).where(eq(organization.id, organizationId)).run();
		tx.update(usersTable).set({ hasDownloadedResticPassword: true }).where(eq(usersTable.id, userId)).run();
	});
};

export const systemController = new Hono()
	.use(requireAuth)
	.post(
		"/recovery-password",
		requireBrowserSession,
		enrollRecoveryPasswordDto,
		validator("json", enrollRecoveryPasswordBodySchema),
		async (c) => {
			const origin = c.req.header("Origin");
			if (!origin || !(await isTrustedSessionOrigin(origin))) {
				return c.json({ message: "Invalid origin" }, 403);
			}

			// Read the stored session: cached cookies must not authorize credential enrollment.
			const session = await auth.api.getSession({
				headers: c.req.raw.headers,
				query: { disableCookieCache: true, disableRefresh: true },
			});

			const sessionAge = session ? Date.now() - new Date(session.session.createdAt).getTime() : Infinity;
			if (
				!session ||
				session.user.id !== c.get("user").id ||
				session.session.authSource !== "browser-session" ||
				!Number.isFinite(sessionAge) ||
				sessionAge < 0 ||
				sessionAge >= 5 * 60 * 1000
			) {
				return c.json({ message: "Sign in again before setting your recovery password" }, 401);
			}

			if ((await getRecoveryPasswordProviders(session.user.id)).length === 0) {
				return c.json({ message: "Initial recovery password enrollment is unavailable" }, 403);
			}

			await auth.api.setPassword({
				headers: c.req.raw.headers,
				body: { newPassword: c.req.valid("json").password },
			});

			return c.json({ success: true });
		},
	)
	.get("/info", systemInfoDto, async (c) => {
		const info = await systemService.getSystemInfo();

		return c.json<SystemInfoDto>(info, 200);
	})
	.get("/updates", getUpdatesDto, async (c) => {
		const updates = await systemService.getUpdates();
		c.header("Cache-Control", "no-store");

		return c.json<UpdateInfoDto>(updates, 200);
	})
	.get("/registration-status", getRegistrationStatusDto, async (c) => {
		const status = await systemService.getRegistrationStatus();

		return c.json<RegistrationStatusDto>(status, 200);
	})
	.put(
		"/registration-status",
		requirePermission("registration.manage"),
		setRegistrationStatusDto,
		validator("json", registrationStatusBody),
		async (c) => {
			const body = c.req.valid("json");

			await systemService.setRegistrationEnabled(body.enabled);

			return c.json<RegistrationStatusDto>(await systemService.getRegistrationStatus(), 200);
		},
	)
	.post(
		"/restic-password",
		requirePermission("recoveryKey.download"),
		downloadResticPasswordDto,
		validator("json", downloadResticPasswordBodySchema),
		async (c) => {
			const user = c.get("user");
			const organizationId = getOrganizationId();
			const body = c.req.valid("json");
			const passwordError = await verifyRecoveryKeyPassword(user.id, body.password, c.get("authSource"));
			if (passwordError) {
				return c.json({ message: passwordError.message }, passwordError.status);
			}

			try {
				const secrets = await db.query.organizationSecretsTable.findFirst({
					where: { organizationId },
				});

				if (!secrets) {
					return c.json({ message: "Organization Restic password not found" }, 404);
				}

				const content = await cryptoUtils.resolveSecret(secrets.resticPassword);

				recordRecoveryKeyExport(organizationId, user.id);

				c.header("Content-Type", "text/plain");
				c.header("Content-Disposition", 'attachment; filename="restic.pass"');

				return c.text(content);
			} catch (_error) {
				return c.json({ message: "Failed to retrieve Restic password" }, 500);
			}
		},
	)
	.get("/password-login-status", getPasswordLoginStatusDto, async (c) => {
		const status = await systemService.getPasswordLoginStatus();

		return c.json<PasswordLoginStatusDto>(status, 200);
	})
	.put(
		"/password-login-status",
		requirePermission("passwordLogin.manage"),
		setPasswordLoginStatusDto,
		validator("json", passwordLoginStatusBody),
		async (c) => {
			const body = c.req.valid("json");

			await systemService.setPasswordLoginDisabled(body.disabled);

			return c.json<PasswordLoginStatusDto>(await systemService.getPasswordLoginStatus(), 200);
		},
	)
	.post(
		"/config-export",
		requirePermission("recoveryKey.download"),
		exportConfigDto,
		validator("json", exportConfigBodySchema),
		async (c) => {
			const user = c.get("user");
			const organizationId = getOrganizationId();
			const body = c.req.valid("json");
			const passwordError = await verifyRecoveryKeyPassword(user.id, body.password, c.get("authSource"));
			if (passwordError) {
				return c.json({ message: passwordError.message }, passwordError.status);
			}

			let content: string;
			try {
				content = await createPassphraseProtectedOrganizationConfigExport(
					organizationId,
					body.exportPassphrase,
				);
			} catch (cause) {
				if (cause instanceof OrganizationResticPasswordNotFoundError) {
					return c.json({ message: cause.message }, 404);
				}

				throw new InternalServerError("Failed to export configuration", { cause });
			}

			recordRecoveryKeyExport(organizationId, user.id);

			c.header("Content-Type", "text/plain");
			c.header("Content-Disposition", 'attachment; filename="zerobyte-config.zbex"');

			return c.text(content);
		},
	)
	.post("/config-import", requireOrgAdmin, importConfigDto, validator("json", importConfigBodySchema), async (c) => {
		assertSharedOperationAllowed("configurationImport");
		const user = c.get("user");
		const organizationId = getOrganizationId();
		const body = c.req.valid("json");

		const result = await importConfig(organizationId, user.id, body.encryptedConfig, body.exportPassphrase);

		return c.json<ImportConfigResponseDto>(
			{
				imported: result.imported,
				warnings: result.warnings,
			},
			200,
		);
	})
	.get("/dev-panel", getDevPanelDto, async (c) => {
		const enabled = systemService.isDevPanelEnabled();

		return c.json<DevPanelDto>({ enabled }, 200);
	});
