import { afterEach, describe, expect, test, vi } from "vitest";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../config";

const validAppSecret = "a".repeat(32);
const validDesktopLaunchSecret = "0123456789abcdef0123456789abcdef";
const fileAppSecret = "b".repeat(32);
const appSecretFixturePath = fileURLToPath(new URL("./fixtures/app-secret.txt", import.meta.url));
const shortAppSecretFixturePath = fileURLToPath(new URL("./fixtures/short-app-secret.txt", import.meta.url));

const createEnv = (overrides: Record<string, string | undefined> = {}) => {
	const env = {
		APP_SECRET: validAppSecret,
		BASE_URL: "http://example.com",
		RESTIC_HOSTNAME: "configured-restic-host",
		...overrides,
	};

	return Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined));
};

const expectParseConfigToExit = (env: Record<string, string | undefined>, message: string) => {
	const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
	const exitSpy = vi.spyOn(process, "exit").mockImplementation((code: string | number | null | undefined) => {
		throw new Error(`process.exit:${code}`);
	});

	expect(() => parseConfig(env)).toThrow("process.exit:1");
	expect(exitSpy).toHaveBeenCalledWith(1);
	expect(consoleError).toHaveBeenCalledWith(expect.stringContaining(message));
};

describe("parseConfig", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test("shared mode is opt-in and storage origins default to deny-all", () => {
		expect(parseConfig(createEnv()).sharedInstance).toEqual({ enabled: false, storageOrigins: [] });
		const shared = parseConfig(
			createEnv({
				SHARED_INSTANCE: "true",
				ENABLE_REMOTE_AGENTS: "true",
				SHARED_STORAGE_ORIGINS: "https://storage.example.com/,https://storage.example.com",
			}),
		);
		expect(shared.sharedInstance).toEqual({ enabled: true, storageOrigins: ["https://storage.example.com"] });
	});

	test.each([
		{ ENABLE_REMOTE_AGENTS: "false" },
		{ ZEROBYTE_RUNTIME: "desktop" },
		{ ENABLE_DEV_PANEL: "true" },
		{ PROVISIONING_PATH: "/operator/config.json" },
		{ DISABLE_RATE_LIMITING: "true" },
		{ ZEROBYTE_AGENT_ALLOW_INSECURE_HTTP: "true" },
		{ SHARED_STORAGE_ORIGINS: "http://storage.example.com" },
		{ SHARED_STORAGE_ORIGINS: "https://storage.example.com/path" },
		{ SHARED_STORAGE_ORIGINS: "https://*.example.com" },
	])("rejects incompatible shared-mode configuration %j", (overrides) => {
		expectParseConfigToExit(
			createEnv({ SHARED_INSTANCE: "true", ENABLE_REMOTE_AGENTS: "true", ...overrides }),
			"SHARED_",
		);
	});

	test("leaves instance auth settings under database control when env overrides are unset", () => {
		const config = parseConfig(createEnv());

		expect(config.authPolicyOverrides).toEqual({
			passwordLoginDisabled: undefined,
			registrationEnabled: undefined,
		});
	});

	test.each(["true", "false"])("parses explicit %s overrides for both instance auth settings", (value) => {
		const config = parseConfig(createEnv({ DISABLE_PASSWORD_LOGIN: value, ENABLE_REGISTRATIONS: value }));

		expect(config.authPolicyOverrides).toEqual({
			passwordLoginDisabled: value === "true",
			registrationEnabled: value === "true",
		});
	});

	test.each(["DISABLE_PASSWORD_LOGIN", "ENABLE_REGISTRATIONS"])("rejects invalid %s values", (name) => {
		expectParseConfigToExit(createEnv({ [name]: "yes" }), name);
	});

	test("Google sign-in and signup are disabled by default, including when credentials are supplied", () => {
		const config = parseConfig(createEnv({ GOOGLE_CLIENT_ID: "client-id", GOOGLE_CLIENT_SECRET: "client-secret" }));

		expect(config.googleSso).toMatchObject({ enabled: false, allowSignup: false });
	});

	test("enables Google sign-in and signup only with explicit environment flags", () => {
		const config = parseConfig(
			createEnv({
				GOOGLE_SSO_ENABLED: "true",
				GOOGLE_SSO_ALLOW_SIGNUP: "true",
				GOOGLE_CLIENT_ID: "client-id",
				GOOGLE_CLIENT_SECRET: "client-secret",
			}),
		);

		expect(config.googleSso).toEqual({
			enabled: true,
			allowSignup: true,
			clientId: "client-id",
			clientSecret: "client-secret",
		});
	});

	test.each([
		{ GOOGLE_CLIENT_ID: "client-id" },
		{ GOOGLE_CLIENT_SECRET: "client-secret" },
		{ GOOGLE_CLIENT_ID: " ", GOOGLE_CLIENT_SECRET: "client-secret" },
	])("rejects incomplete Google credentials when enabled: %j", (credentials) => {
		expectParseConfigToExit(
			createEnv({ GOOGLE_SSO_ENABLED: "true", ...credentials }),
			"GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are required",
		);
	});

	test("does not enable Google sign-in in desktop mode", () => {
		const config = parseConfig(
			createEnv({
				ZEROBYTE_RUNTIME: "desktop",
				GOOGLE_SSO_ENABLED: "true",
				GOOGLE_CLIENT_ID: "client-id",
				GOOGLE_CLIENT_SECRET: "client-secret",
			}),
		);

		expect(config.googleSso.enabled).toBe(false);
	});

	test("GitHub sign-in and signup are disabled by default, including when credentials are supplied", () => {
		const config = parseConfig(createEnv({ GITHUB_CLIENT_ID: "client-id", GITHUB_CLIENT_SECRET: "client-secret" }));

		expect(config.githubSso).toMatchObject({ enabled: false, allowSignup: false });
	});

	test("enables GitHub sign-in and signup only with explicit environment flags", () => {
		const config = parseConfig(
			createEnv({
				GITHUB_SSO_ENABLED: "true",
				GITHUB_SSO_ALLOW_SIGNUP: "true",
				GITHUB_CLIENT_ID: "client-id",
				GITHUB_CLIENT_SECRET: "client-secret",
			}),
		);

		expect(config.githubSso).toEqual({
			enabled: true,
			allowSignup: true,
			clientId: "client-id",
			clientSecret: "client-secret",
		});
	});

	test.each([
		{ GITHUB_CLIENT_ID: "client-id" },
		{ GITHUB_CLIENT_SECRET: "client-secret" },
		{ GITHUB_CLIENT_ID: " ", GITHUB_CLIENT_SECRET: "client-secret" },
	])("rejects incomplete GitHub credentials when enabled: %j", (credentials) => {
		expectParseConfigToExit(
			createEnv({ GITHUB_SSO_ENABLED: "true", ...credentials }),
			"GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET are required",
		);
	});

	test("does not enable GitHub sign-in in desktop mode", () => {
		const config = parseConfig(
			createEnv({
				ZEROBYTE_RUNTIME: "desktop",
				GITHUB_SSO_ENABLED: "true",
				GITHUB_CLIENT_ID: "client-id",
				GITHUB_CLIENT_SECRET: "client-secret",
			}),
		);

		expect(config.githubSso.enabled).toBe(false);
	});

	test("parses quoted origins and derives runtime flags", () => {
		const config = parseConfig(
			createEnv({
				NODE_ENV: "development",
				BASE_URL: '"https://example.com"',
				TRUSTED_ORIGINS: '"https://admin.example.com", "http://localhost:3000"',
				TRUST_PROXY: "true",
				DISABLE_RATE_LIMITING: "true",
				ENABLE_DEV_PANEL: "true",
				SERVER_IP: "0.0.0.0",
				SERVER_IDLE_TIMEOUT: "120",
				WEBHOOK_TIMEOUT: "90",
				PORT: "8080",
				APP_VERSION: "1.2.3",
				MIGRATIONS_PATH: "/tmp/migrations",
				PROVISIONING_PATH: "/tmp/provisioning",
			}),
		);

		expect(config).toEqual({
			sharedInstance: { enabled: false, storageOrigins: [] },
			__prod__: false,
			environment: "development",
			serverIp: "0.0.0.0",
			serverIdleTimeout: 120,
			webhookTimeout: 90,
			resticHostname: "configured-restic-host",
			port: 8080,
			migrationsPath: "/tmp/migrations",
			appVersion: "1.2.3",
			trustedOrigins: ["https://admin.example.com", "http://localhost:3000", "https://example.com"],
			trustProxy: true,
			appSecret: validAppSecret,
			baseUrl: "https://example.com",
			runtime: "server",
			devAgentPort: 0,
			desktop: {
				resourcesDir: undefined,
				launchSecret: undefined,
			},
			resticCommand: "restic",
			isSecure: true,
			authPolicyOverrides: { passwordLoginDisabled: undefined, registrationEnabled: undefined },
			googleSso: { enabled: false, allowSignup: false, clientId: "", clientSecret: "" },
			githubSso: { enabled: false, allowSignup: false, clientId: "", clientSecret: "" },
			flags: {
				disableRateLimiting: true,
				enableDevPanel: true,
				enableRemoteAgents: false,
				allowInsecureAgentHttp: false,
			},
			provisioningPath: "/tmp/provisioning",
			allowedHosts: ["example.com", "admin.example.com", "localhost:3000"],
			webhookAllowedOrigins: [],
		});
	});

	test.each([
		[undefined, false],
		["false", false],
		["", false],
		["1", false],
		["TRUE", false],
		["true", true],
	])("enables remote agents only with ENABLE_REMOTE_AGENTS=true (%s)", (value, expected) => {
		const config = parseConfig(createEnv({ ENABLE_REMOTE_AGENTS: value }));

		expect(config.flags.enableRemoteAgents).toBe(expected);
	});

	test.each([undefined, "false", "1", "TRUE", "true"])(
		"allows insecure agent HTTP only with an explicit true value (%s)",
		(value) => {
			const config = parseConfig(createEnv({ ZEROBYTE_AGENT_ALLOW_INSECURE_HTTP: value }));

			expect(config.flags.allowInsecureAgentHttp).toBe(value === "true");
		},
	);

	test("uses the configured RESTIC_HOSTNAME when present", () => {
		const config = parseConfig(
			createEnv({
				RESTIC_HOSTNAME: "manual-restic-host",
			}),
		);

		expect(config.resticHostname).toBe("manual-restic-host");
	});

	test("defaults the server idle timeout to 60 seconds", () => {
		const config = parseConfig(createEnv());

		expect(config.serverIdleTimeout).toBe(60);
	});

	test.each([
		[-1, 1],
		[0, 1],
		[1, 1],
		[120, 120],
		[255, 255],
		[256, 255],
		[1000, 255],
	])("normalizes a server idle timeout of %i to %i seconds", (timeout, expected) => {
		const config = parseConfig(
			createEnv({
				SERVER_IDLE_TIMEOUT: String(timeout),
			}),
		);

		expect(config.serverIdleTimeout).toBe(expected);
	});

	test.each(["1.5", "invalid"])("exits when the server idle timeout is %s", (timeout) => {
		expectParseConfigToExit(
			createEnv({
				SERVER_IDLE_TIMEOUT: timeout,
			}),
			"SERVER_IDLE_TIMEOUT",
		);
	});

	test("parses desktop runtime values when present", () => {
		const config = parseConfig(
			createEnv({
				ZEROBYTE_RUNTIME: "desktop",
				ZEROBYTE_DESKTOP_RESOURCES_DIR: "desktop-resources",
				ZEROBYTE_DESKTOP_LAUNCH_SECRET: validDesktopLaunchSecret,
			}),
		);

		expect(config.runtime).toBe("desktop");
		expect(config.desktop.resourcesDir).toBe("desktop-resources");
		expect(config.desktop.launchSecret).toBe(validDesktopLaunchSecret);
	});

	test("exits when ZEROBYTE_DESKTOP_LAUNCH_SECRET is too short", () => {
		expectParseConfigToExit(
			createEnv({
				ZEROBYTE_DESKTOP_LAUNCH_SECRET: "a",
			}),
			"ZEROBYTE_DESKTOP_LAUNCH_SECRET must be between 32 and 256 characters long.",
		);
	});

	test("exits when ZEROBYTE_DESKTOP_LAUNCH_SECRET is too long", () => {
		expectParseConfigToExit(
			createEnv({
				ZEROBYTE_DESKTOP_LAUNCH_SECRET: "a".repeat(257),
			}),
			"ZEROBYTE_DESKTOP_LAUNCH_SECRET must be between 32 and 256 characters long.",
		);
	});

	test("reads APP_SECRET from APP_SECRET_FILE", () => {
		const config = parseConfig(
			createEnv({
				APP_SECRET: undefined,
				APP_SECRET_FILE: appSecretFixturePath,
			}),
		);

		expect(config.appSecret).toBe(fileAppSecret);
	});

	test("reads APP_SECRET from APP_SECRET_FILE when APP_SECRET is empty", () => {
		const config = parseConfig(
			createEnv({
				APP_SECRET: "",
				APP_SECRET_FILE: appSecretFixturePath,
			}),
		);

		expect(config.appSecret).toBe(fileAppSecret);
	});

	test("exits when APP_SECRET is missing", () => {
		expectParseConfigToExit(
			createEnv({
				APP_SECRET: undefined,
			}),
			"APP_SECRET is not configured.",
		);
	});

	test("exits when both APP_SECRET and APP_SECRET_FILE are set", () => {
		expectParseConfigToExit(
			createEnv({
				APP_SECRET_FILE: "/run/secrets/app-secret",
			}),
			"Both APP_SECRET and APP_SECRET_FILE are set. Please set only one of these.",
		);
	});

	test("exits when APP_SECRET_FILE cannot be read", () => {
		expectParseConfigToExit(
			createEnv({
				APP_SECRET: undefined,
				APP_SECRET_FILE: "/path/that/does/not/exist",
			}),
			"Failed to read APP_SECRET from file:",
		);
	});

	test("exits when APP_SECRET_FILE contains a secret with an invalid length", () => {
		expectParseConfigToExit(
			createEnv({
				APP_SECRET: undefined,
				APP_SECRET_FILE: shortAppSecretFixturePath,
			}),
			"The secret read from APP_SECRET_FILE must be between 32 and 256 characters long.",
		);
	});

	test("exits when no valid trusted origins are provided", () => {
		expectParseConfigToExit(
			createEnv({
				BASE_URL: "notaurl",
			}),
			"No valid trusted origins provided. Please check the BASE_URL and TRUSTED_ORIGINS environment variables.",
		);
	});
});
