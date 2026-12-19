import { describe, expect, test } from "vitest";
import { config } from "~/server/core/config";
import { assertNotificationTargetAllowed } from "../utils/notification-target-policy";

describe("assertNotificationTargetAllowed", () => {
	test("allows built-in email SMTP targets without the webhook allowlist", () => {
		const notificationConfig = {
			type: "email" as const,
			smtpHost: "smtp.example.com",
			smtpPort: 587,
			from: "backups@example.com",
			to: ["admin@example.com"],
			useTLS: true,
		};

		expect(() => assertNotificationTargetAllowed(notificationConfig, [])).not.toThrow();
	});

	test("rejects notification types that are not classified by the SSRF policy", () => {
		expect(() => assertNotificationTargetAllowed({ type: "future-networked" } as never, [])).toThrow(
			'Unsupported notification type "future-networked" for the SSRF policy.',
		);
	});

	test("allows fixed-provider custom Shoutrrr services without a network target allowlist", () => {
		expect(() =>
			assertNotificationTargetAllowed({ type: "custom", shoutrrrUrl: "discord://token@webhook-id" }, []),
		).not.toThrow();
	});

	test.each(["googlechat", "hangouts"])("only exempts the official %s origin", (scheme) => {
		const check = (host: string, allowed: string[] = []) =>
			assertNotificationTargetAllowed(
				{ type: "custom", shoutrrrUrl: `${scheme}://${host}/v1/spaces/test` },
				allowed,
			);

		expect(() => check("")).not.toThrow();
		expect(() => check("chat.googleapis.com")).not.toThrow();
		expect(() => check("chat.googleapis.com:8443")).toThrow("WEBHOOK_ALLOWED_ORIGINS");
		expect(() => check("chat.example.com")).toThrow("WEBHOOK_ALLOWED_ORIGINS");
		expect(() => check("chat.example.com", ["https://chat.example.com"])).not.toThrow();
	});

	test.each(["host=other.example.com", "Port=9000", "disabletls=yes&DisableTLS=no", "disabletls=invalid"])(
		"rejects Signal destination overrides and ambiguous settings (%s)",
		(query) => {
			const shoutrrrUrl = `signal://signal.example.com:8080/send?${query}`;
			expect(() =>
				assertNotificationTargetAllowed({ type: "custom", shoutrrrUrl }, ["https://signal.example.com:8080"]),
			).toThrow("Signal");
		},
	);

	test("checks Signal's effective scheme and default port", () => {
		const target = { type: "custom" as const, shoutrrrUrl: "signal://signal.example.com/send" };
		expect(() => assertNotificationTargetAllowed(target, ["https://signal.example.com"])).toThrow(
			"WEBHOOK_ALLOWED_ORIGINS",
		);
		expect(() => assertNotificationTargetAllowed(target, ["https://signal.example.com:8080"])).not.toThrow();
	});

	test.each([
		["http", ["true", "1", "Yes", "Y"]],
		["https", ["FALSE", "0", "No", "n"]],
	] as const)("checks Signal DisableTLS aliases against the %s origin", (scheme, values) => {
		const otherScheme = scheme === "https" ? "http" : "https";
		for (const value of values) {
			const target = {
				type: "custom" as const,
				shoutrrrUrl: `signal://signal.example.com:9000/send?DisableTLS=${value}`,
			};
			expect(() =>
				assertNotificationTargetAllowed(target, [`${scheme}://signal.example.com:9000`]),
			).not.toThrow();
			expect(() => assertNotificationTargetAllowed(target, [`${otherScheme}://signal.example.com:9000`])).toThrow(
				"WEBHOOK_ALLOWED_ORIGINS",
			);
		}
	});

	test("requires custom generic targets to match the allowlist", () => {
		expect(() =>
			assertNotificationTargetAllowed({ type: "custom", shoutrrrUrl: "generic://hooks.example.com/path" }, []),
		).toThrow("Add https://hooks.example.com to WEBHOOK_ALLOWED_ORIGINS");

		expect(() =>
			assertNotificationTargetAllowed({ type: "custom", shoutrrrUrl: "generic://hooks.example.com/path" }, [
				"https://hooks.example.com",
			]),
		).not.toThrow();
	});

	test("requires custom generic shortcut targets to match the allowlist", () => {
		expect(() =>
			assertNotificationTargetAllowed({ type: "custom", shoutrrrUrl: "generic+http://127.0.0.1:8080/webhook" }, [
				"http://127.0.0.1:8080",
			]),
		).not.toThrow();
	});

	test("requires custom smtp targets to match by scheme, host, and port", () => {
		const notificationConfig = {
			type: "custom" as const,
			shoutrrrUrl: "smtp://127.0.0.1:2525/?from=test@example.com&to=admin@example.com",
		};

		expect(() => assertNotificationTargetAllowed(notificationConfig, [])).toThrow(
			"Add smtp://127.0.0.1:2525 to WEBHOOK_ALLOWED_ORIGINS",
		);

		expect(() => assertNotificationTargetAllowed(notificationConfig, ["smtp://127.0.0.1:2525"])).not.toThrow();
		expect(() => assertNotificationTargetAllowed(notificationConfig, ["smtp://127.0.0.1:25"])).toThrow();
	});

	test("rejects custom Shoutrrr schemes that are not classified by the SSRF policy", () => {
		expect(() =>
			assertNotificationTargetAllowed({ type: "custom", shoutrrrUrl: "unknown://example.com/path" }, []),
		).toThrow('Custom Shoutrrr scheme "unknown" is not supported by the SSRF policy.');
	});
});

test("desktop notification targets do not require an origin allowlist", () => {
	const originalRuntime = config.runtime;
	config.runtime = "desktop";
	try {
		expect(() =>
			assertNotificationTargetAllowed({ type: "generic", url: "http://127.0.0.1:8080/hook", method: "POST" }, []),
		).not.toThrow();
		expect(() =>
			assertNotificationTargetAllowed({ type: "custom", shoutrrrUrl: "generic+http://127.0.0.1:8080/hook" }, []),
		).not.toThrow();
	} finally {
		config.runtime = originalRuntime;
	}
});
