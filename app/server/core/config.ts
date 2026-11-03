import { readFileSync } from "node:fs";
import { prettifyError, z } from "zod";
import "dotenv/config";
import { resolveResticHostname } from "@zerobyte/core/node";
import { buildAllowedHosts } from "../lib/auth/base-url";
import { toMessage, unquote } from "@zerobyte/core/utils";

const envSchema = z
	.object({
		NODE_ENV: z.enum(["development", "production", "test"]).default("production"),
		SERVER_IP: z.string().default("localhost"),
		SERVER_IDLE_TIMEOUT: z.coerce
			.number()
			.int()
			.transform((timeout) => Math.min(255, Math.max(1, timeout)))
			.default(60),
		WEBHOOK_TIMEOUT: z.coerce.number().int().default(60),
		RESTIC_HOSTNAME: z.string().optional(),
		PORT: z.coerce.number().int().default(4096),
		MIGRATIONS_PATH: z.string().optional(),
		APP_VERSION: z.string().default("dev"),
		TRUSTED_ORIGINS: z.string().optional(),
		PORTLESS_URL: z.string().optional(),
		PORTLESS_TAILSCALE_URL: z.string().optional(),
		TRUST_PROXY: z.string().default("false"),
		DISABLE_RATE_LIMITING: z.string().default("false"),
		DISABLE_PASSWORD_LOGIN: z.enum(["true", "false"]).optional(),
		ENABLE_REGISTRATIONS: z.enum(["true", "false"]).optional(),
		APP_SECRET: z.preprocess((value) => (value === "" ? undefined : value), z.string().min(32).max(256).optional()),
		APP_SECRET_FILE: z.string().optional(),
		BASE_URL: z.string(),
		GOOGLE_SSO_ENABLED: z.enum(["true", "false"]).default("false"),
		GOOGLE_SSO_ALLOW_SIGNUP: z.enum(["true", "false"]).default("false"),
		GOOGLE_CLIENT_ID: z.string().trim().optional(),
		GOOGLE_CLIENT_SECRET: z.string().trim().optional(),
		GITHUB_SSO_ENABLED: z.enum(["true", "false"]).default("false"),
		GITHUB_SSO_ALLOW_SIGNUP: z.enum(["true", "false"]).default("false"),
		GITHUB_CLIENT_ID: z.string().trim().optional(),
		GITHUB_CLIENT_SECRET: z.string().trim().optional(),
		ENABLE_DEV_PANEL: z.string().default("false"),
		ENABLE_REMOTE_AGENTS: z.string().default("false"),
		SHARED_INSTANCE: z.enum(["true", "false"]).default("false"),
		SHARED_STORAGE_ORIGINS: z.string().default(""),
		ZEROBYTE_AGENT_ALLOW_INSECURE_HTTP: z.string().default("false"),
		WEBHOOK_ALLOWED_ORIGINS: z.string().optional(),
		PROVISIONING_PATH: z.string().optional(),
		RESTIC_COMMAND: z.string().default("restic"),
		ZEROBYTE_RUNTIME: z.enum(["server", "desktop"]).default("server"),
		ZEROBYTE_DEV_AGENT_PORT: z.coerce.number().int().default(0),
		ZEROBYTE_DESKTOP_RESOURCES_DIR: z.string().optional(),
		ZEROBYTE_DESKTOP_LAUNCH_SECRET: z.preprocess(
			(value) => (value === "" ? undefined : value),
			z
				.string()
				.min(32, "ZEROBYTE_DESKTOP_LAUNCH_SECRET must be between 32 and 256 characters long.")
				.max(256, "ZEROBYTE_DESKTOP_LAUNCH_SECRET must be between 32 and 256 characters long.")
				.optional(),
		),
	})
	.transform((s, ctx) => {
		if (s.GOOGLE_SSO_ENABLED === "true" && (!s.GOOGLE_CLIENT_ID || !s.GOOGLE_CLIENT_SECRET)) {
			ctx.addIssue({
				code: "custom",
				message: "GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are required when GOOGLE_SSO_ENABLED is true.",
			});
		}

		if (s.GITHUB_SSO_ENABLED === "true" && (!s.GITHUB_CLIENT_ID || !s.GITHUB_CLIENT_SECRET)) {
			ctx.addIssue({
				code: "custom",
				message: "GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET are required when GITHUB_SSO_ENABLED is true.",
			});
		}

		const sharedStorageOrigins: string[] = [];
		for (const value of s.SHARED_STORAGE_ORIGINS.split(",")
			.map((value) => value.trim())
			.filter(Boolean)) {
			try {
				const url = new URL(value);
				if (
					url.hostname.includes("*") ||
					url.protocol !== "https:" ||
					url.username ||
					url.password ||
					url.pathname !== "/" ||
					url.search ||
					url.hash
				) {
					throw new Error("Invalid storage origin");
				}
				sharedStorageOrigins.push(url.origin);
			} catch {
				ctx.addIssue({
					code: "custom",
					message:
						"SHARED_STORAGE_ORIGINS must contain exact HTTPS origins without credentials, paths, queries or fragments.",
				});
			}
		}

		if (s.SHARED_INSTANCE === "true") {
			if (s.ZEROBYTE_RUNTIME !== "server" || s.ENABLE_REMOTE_AGENTS !== "true") {
				ctx.addIssue({
					code: "custom",
					message: "SHARED_INSTANCE requires server runtime and ENABLE_REMOTE_AGENTS=true.",
				});
			}
			if (
				s.ENABLE_DEV_PANEL === "true" ||
				s.PROVISIONING_PATH ||
				s.DISABLE_RATE_LIMITING === "true" ||
				s.ZEROBYTE_AGENT_ALLOW_INSECURE_HTTP === "true"
			) {
				ctx.addIssue({
					code: "custom",
					message:
						"SHARED_INSTANCE forbids provisioning, the dev panel, disabled rate limiting and insecure agent connections.",
				});
			}
		}

		let baseUrl = unquote(s.BASE_URL);
		const trustedOrigins = s.TRUSTED_ORIGINS?.split(",").map(unquote).filter(Boolean) ?? [];

		if (s.NODE_ENV === "development") {
			if (s.PORTLESS_URL) {
				trustedOrigins.push(unquote(s.PORTLESS_URL));
			}

			if (s.PORTLESS_TAILSCALE_URL) {
				baseUrl = unquote(s.PORTLESS_TAILSCALE_URL);
				trustedOrigins.push(baseUrl);
			}
		}

		trustedOrigins.push(baseUrl);
		const uniqueTrustedOrigins = Array.from(new Set(trustedOrigins));
		const webhookAllowedOrigins = s.WEBHOOK_ALLOWED_ORIGINS?.split(",").map(unquote).filter(Boolean) ?? [];
		const authOrigins = [baseUrl, ...uniqueTrustedOrigins];
		const { allowedHosts, invalidOrigins } = buildAllowedHosts(authOrigins);
		let appSecret = s.APP_SECRET;
		const resticCommand = unquote(s.RESTIC_COMMAND);

		if (!appSecret && !s.APP_SECRET_FILE) {
			const errorMessage = [
				"",
				"================================================================================",
				"APP_SECRET is not configured.",
				"",
				"This secret is required for encrypting sensitive data in the database.",
				"",
				"To generate a new secret, run:",
				"  openssl rand -hex 32",
				"",
				"Then set the APP_SECRET environment variable with the generated value.",
				"",
				"IMPORTANT: Store this secret securely and back it up. If lost, encrypted data",
				"in the database will be unrecoverable.",
				"================================================================================",
			].join("\n");

			ctx.addIssue({
				code: "custom",
				message: errorMessage,
			});
		}

		if (s.APP_SECRET && s.APP_SECRET_FILE) {
			ctx.addIssue({
				code: "custom",
				message: "Both APP_SECRET and APP_SECRET_FILE are set. Please set only one of these.",
			});
		}

		if (s.APP_SECRET_FILE) {
			try {
				appSecret = readFileSync(s.APP_SECRET_FILE, "utf-8").trim();
				if (appSecret.length < 32 || appSecret.length > 256) {
					ctx.addIssue({
						code: "custom",
						message: "The secret read from APP_SECRET_FILE must be between 32 and 256 characters long.",
					});
				}
			} catch (err) {
				ctx.addIssue({
					code: "custom",
					message: `Failed to read APP_SECRET from file: ${toMessage(err)}`,
				});
			}
		}

		for (const origin of invalidOrigins) {
			console.warn(
				`Ignoring invalid origin in configuration: ${origin}. Make sure it is a valid URL with a protocol (e.g. https://example.com)`,
			);
		}

		if (allowedHosts.length === 0) {
			ctx.addIssue({
				code: "custom",
				message:
					"No valid trusted origins provided. Please check the BASE_URL and TRUSTED_ORIGINS environment variables.",
			});
		}

		return {
			__prod__: s.NODE_ENV === "production",
			environment: s.NODE_ENV,
			serverIp: s.SERVER_IP,
			serverIdleTimeout: s.SERVER_IDLE_TIMEOUT,
			webhookTimeout: s.WEBHOOK_TIMEOUT,
			resticHostname: s.RESTIC_HOSTNAME || resolveResticHostname(),
			port: s.PORT,
			migrationsPath: s.MIGRATIONS_PATH,
			appVersion: s.APP_VERSION,
			trustedOrigins: uniqueTrustedOrigins,
			trustProxy: s.TRUST_PROXY === "true",
			appSecret: appSecret ?? "",
			baseUrl,
			isSecure: baseUrl.startsWith("https://"),
			authPolicyOverrides: {
				passwordLoginDisabled:
					s.DISABLE_PASSWORD_LOGIN === undefined ? undefined : s.DISABLE_PASSWORD_LOGIN === "true",
				registrationEnabled:
					s.ENABLE_REGISTRATIONS === undefined ? undefined : s.ENABLE_REGISTRATIONS === "true",
			},
			googleSso: {
				enabled: s.GOOGLE_SSO_ENABLED === "true" && s.ZEROBYTE_RUNTIME === "server",
				allowSignup: s.GOOGLE_SSO_ALLOW_SIGNUP === "true",
				clientId: s.GOOGLE_CLIENT_ID ?? "",
				clientSecret: s.GOOGLE_CLIENT_SECRET ?? "",
			},
			githubSso: {
				enabled: s.GITHUB_SSO_ENABLED === "true" && s.ZEROBYTE_RUNTIME === "server",
				allowSignup: s.GITHUB_SSO_ALLOW_SIGNUP === "true",
				clientId: s.GITHUB_CLIENT_ID ?? "",
				clientSecret: s.GITHUB_CLIENT_SECRET ?? "",
			},
			sharedInstance: {
				enabled: s.SHARED_INSTANCE === "true",
				storageOrigins: [...new Set(sharedStorageOrigins)],
			},
			flags: {
				disableRateLimiting: s.DISABLE_RATE_LIMITING === "true" || s.NODE_ENV === "test",
				enableDevPanel: s.ENABLE_DEV_PANEL === "true",
				enableRemoteAgents: s.ENABLE_REMOTE_AGENTS === "true",
				allowInsecureAgentHttp: s.ZEROBYTE_AGENT_ALLOW_INSECURE_HTTP === "true",
			},
			provisioningPath: s.PROVISIONING_PATH,
			allowedHosts,
			webhookAllowedOrigins,
			runtime: s.ZEROBYTE_RUNTIME,
			devAgentPort: s.NODE_ENV === "development" ? s.ZEROBYTE_DEV_AGENT_PORT : 0,
			desktop: {
				resourcesDir: s.ZEROBYTE_DESKTOP_RESOURCES_DIR,
				launchSecret: s.ZEROBYTE_DESKTOP_LAUNCH_SECRET,
			},
			resticCommand,
		};
	});

export const parseConfig = (env: unknown) => {
	const result = envSchema.safeParse(env);

	if (!result.success) {
		console.error(`Environment variable validation failed: ${prettifyError(result.error)}`);
		process.exit(1);
	}

	if (!result.data.appSecret) {
		console.error(
			"APP_SECRET is required but was not provided. Please set the APP_SECRET environment variable or provide a file with APP_SECRET_FILE.",
		);
		process.exit(1);
	}

	return result.data;
};

export const config = parseConfig(process.env);
