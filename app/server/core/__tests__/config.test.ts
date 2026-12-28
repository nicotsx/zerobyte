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
			deploymentMode: "standard",
			devAgentPort: 0,
			desktop: {
				resourcesDir: undefined,
				launchSecret: undefined,
			},
			resticCommand: "restic",
			isSecure: true,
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

	test.each([undefined, "true"])("controller deployment enables remote agents (%s)", (value) => {
		const config = parseConfig(createEnv({ ZEROBYTE_DEPLOYMENT_MODE: "controller", ENABLE_REMOTE_AGENTS: value }));
		expect(config.deploymentMode).toBe("controller");
		expect(config.flags.enableRemoteAgents).toBe(true);
	});

	test.each(["false", "", "0", "TRUE"])(
		"rejects conflicting remote settings in controller deployment (%s)",
		(value) => {
			expectParseConfigToExit(
				createEnv({ ZEROBYTE_DEPLOYMENT_MODE: "controller", ENABLE_REMOTE_AGENTS: value }),
				"requires ENABLE_REMOTE_AGENTS=true or unset",
			);
		},
	);

	test("rejects unknown deployments and controller desktop configurations", () => {
		expectParseConfigToExit(createEnv({ ZEROBYTE_DEPLOYMENT_MODE: "other" }), "ZEROBYTE_DEPLOYMENT_MODE");
		expectParseConfigToExit(
			createEnv({ ZEROBYTE_DEPLOYMENT_MODE: "controller", ZEROBYTE_RUNTIME: "desktop" }),
			"unavailable on desktop",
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
