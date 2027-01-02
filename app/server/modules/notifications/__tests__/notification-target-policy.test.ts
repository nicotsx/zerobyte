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

	test("allows the default Telegram API and checks custom API origins", () => {
		const check = (query: string, allowed: string[] = []) =>
			assertNotificationTargetAllowed(
				{ type: "custom", shoutrrrUrl: `telegram://123:token@telegram?channels=123${query}` },
				allowed,
			);

		expect(() => check("")).not.toThrow();
		expect(() => check("&apiurl=")).not.toThrow();
		expect(() => check("&apiurl=https://api.telegram.org")).not.toThrow();
		expect(() => check("&apiurl=https://api.telegram.org:8443")).toThrow("WEBHOOK_ALLOWED_ORIGINS");

		const query = "&Api%55rl=https%3A%2F%2Fbot.example.com%3A8443%2Fapi";
		expect(() => check(query, ["https://bot.example.com"])).toThrow("WEBHOOK_ALLOWED_ORIGINS");
		expect(() => check(query, ["https://bot.example.com:8443"])).not.toThrow();
	});

	test("checks the SMTP server when the token endpoint is empty", () => {
		const smtp = "smtp://mail.example.com:587";
		const target = { type: "custom" as const, shoutrrrUrl: `${smtp}/?tokenurl=` };

		expect(() => assertNotificationTargetAllowed(target, [])).toThrow("WEBHOOK_ALLOWED_ORIGINS");
		expect(() => assertNotificationTargetAllowed(target, [smtp])).not.toThrow();
	});

	test("requires both the SMTP server and its OAuth token endpoint to be allowed", () => {
		const smtp = "smtp://mail.example.com:587";
		const oauth = "https://auth.example.com";
		const target = {
			type: "custom" as const,
			shoutrrrUrl: `${smtp}/?auth=OAuth2&TokenURL=${oauth}/token`,
		};

		expect(() => assertNotificationTargetAllowed(target, [smtp])).toThrow("WEBHOOK_ALLOWED_ORIGINS");
		expect(() => assertNotificationTargetAllowed(target, [oauth])).toThrow("WEBHOOK_ALLOWED_ORIGINS");
		expect(() => assertNotificationTargetAllowed(target, [smtp, oauth])).not.toThrow();
	});

	test.each([
		[
			"telegram://123:token@telegram?apiurl=https://example.com&APIURL=https://example.com",
			"Specify apiurl only once.",
		],
		[
			"smtp://example.com/?tokenurl=https://example.com&tokenurl=https://example.com",
			"Specify tokenurl only once.",
		],
		["telegram://123:token@telegram?apiurl=&APIURL=https://example.com", "Specify apiurl only once."],
		["smtp://example.com/?tokenurl=&tokenurl=", "Specify tokenurl only once."],
		["telegram://123:token@telegram?apiurl=/relative", "Invalid notification apiurl endpoint."],
		["telegram://123:token@telegram?apiurl=https:///example.com", "Invalid notification apiurl endpoint."],
		["telegram://123:token@telegram?apiurl=https://example.com%5Cpath", "Invalid notification apiurl endpoint."],
		["telegram://123:token@telegram?apiurl=https://user@example.com", "Invalid notification apiurl endpoint."],
		["telegram://123:token@telegram?ap%C4%B0url=https://example.com", "Invalid notification parameter name."],
		["smtp://example.com/?tokenurl=smtp://example.com", "Invalid notification tokenurl endpoint."],
	])("rejects ambiguous or invalid provider endpoints (%s)", (shoutrrrUrl, expectedError) => {
		expect(() =>
			assertNotificationTargetAllowed({ type: "custom", shoutrrrUrl }, [
				"https://example.com",
				"smtp://example.com",
			]),
		).toThrow(expectedError);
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

	test.each(["host=other.example.com", "Port=9000"])("rejects Signal destination overrides (%s)", (query) => {
		const shoutrrrUrl = `signal://signal.example.com:8080/send?${query}`;
		expect(() =>
			assertNotificationTargetAllowed({ type: "custom", shoutrrrUrl }, ["https://signal.example.com:8080"]),
		).toThrow("Signal");
	});

	test("checks Signal's effective scheme and default port", () => {
		const target = { type: "custom" as const, shoutrrrUrl: "signal://signal.example.com/send" };
		expect(() => assertNotificationTargetAllowed(target, ["https://signal.example.com"])).toThrow(
			"WEBHOOK_ALLOWED_ORIGINS",
		);
		expect(() => assertNotificationTargetAllowed(target, ["https://signal.example.com:8080"])).not.toThrow();
	});

	test.each(["generic", "gotify", "matrix", "mattermost", "signal", "ntfy", "bark", "rocketchat"])(
		"checks %s against the effective transport and port",
		(provider) => {
			const check = (query: string, scheme: string) =>
				assertNotificationTargetAllowed(
					{ type: "custom", shoutrrrUrl: `${provider}://push.example.com:9000/path?${query}` },
					[`${scheme}://push.example.com:9000`],
				);

			for (const value of ["true", "1", "Yes", "Y"]) {
				expect(() => check(`DisableTLS=${value}`, "http")).not.toThrow();
				expect(() => check(`DisableTLS=${value}`, "https")).toThrow("WEBHOOK_ALLOWED_ORIGINS");
			}
			for (const value of ["FALSE", "0", "No", "n"]) {
				expect(() => check(`DisableTLS=${value}`, "https")).not.toThrow();
				expect(() => check(`DisableTLS=${value}`, "http")).toThrow("WEBHOOK_ALLOWED_ORIGINS");
			}

			expect(() => check("D%C4%B0sableTLS=true", "https")).toThrow("WEBHOOK_ALLOWED_ORIGINS");
			expect(() => check("disabletls=yes&DisableTLS=no", "https")).toThrow("only once");
			expect(() => check("disabletls=invalid", "https")).toThrow("Invalid");
		},
	);

	test.each(["ntfy", "bark"])("checks the legacy scheme setting for %s", (provider) => {
		const check = (query: string, scheme: string) =>
			assertNotificationTargetAllowed(
				{ type: "custom", shoutrrrUrl: `${provider}://push.example.com/topic?${query}` },
				[`${scheme}://push.example.com`],
			);

		expect(() => check("Scheme=HTTP", "http")).not.toThrow();
		expect(() => check("Scheme=HTTP", "https")).toThrow("WEBHOOK_ALLOWED_ORIGINS");
		expect(() => check("scheme=Https", "https")).not.toThrow();
		expect(() => check("scheme=ftp", "https")).toThrow("Invalid");
		expect(() => check("scheme=http&Scheme=https", "https")).toThrow("only once");
		expect(() => check("disabletls=yes&scheme=https", "https")).toThrow("only once");
	});

	test("only exempts the default HTTPS origin for ntfy", () => {
		const check = (suffix: string) =>
			assertNotificationTargetAllowed({ type: "custom", shoutrrrUrl: `ntfy://ntfy.sh${suffix}` }, []);
		expect(() => check("/topic")).not.toThrow();
		expect(() => check(":443/topic")).not.toThrow();
		expect(() => check(":8443/topic")).toThrow("WEBHOOK_ALLOWED_ORIGINS");
		expect(() => check("/topic?disabletls=yes")).toThrow("WEBHOOK_ALLOWED_ORIGINS");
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

	test.each([
		["generic+http://127.0.0.1:8080/webhook?disabletls=false", "http://127.0.0.1:8080"],
		["generic+https://hooks.example.com/webhook?disabletls=true", "https://hooks.example.com"],
		["mqtt://broker.example.com:1883/topic", "mqtt://broker.example.com:1883"],
		["mqtts:///topic", "mqtts://localhost"],
	])("checks the effective origin of %s", (shoutrrrUrl, origin) => {
		const target = { type: "custom" as const, shoutrrrUrl };
		expect(() => assertNotificationTargetAllowed(target, [])).toThrow(`Add ${origin} to WEBHOOK_ALLOWED_ORIGINS`);
		expect(() => assertNotificationTargetAllowed(target, [origin])).not.toThrow();
	});

	test("only checks built-in ntfy targets with a custom server", () => {
		const target = { type: "ntfy", topic: "backups", priority: "default" } as const;
		expect(() => assertNotificationTargetAllowed(target, [])).not.toThrow();
		expect(() => assertNotificationTargetAllowed({ ...target, serverUrl: "https://push.example.com" }, [])).toThrow(
			"Add https://push.example.com to WEBHOOK_ALLOWED_ORIGINS",
		);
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

	test.each(["unknown", "constructor"])("rejects unregistered Shoutrrr scheme %s", (scheme) => {
		expect(() =>
			assertNotificationTargetAllowed({ type: "custom", shoutrrrUrl: `${scheme}://example.com/path` }, []),
		).toThrow(`Custom Shoutrrr scheme "${scheme}" is not supported by the SSRF policy.`);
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
		expect(() =>
			assertNotificationTargetAllowed(
				{ type: "custom", shoutrrrUrl: "telegram://123:token@telegram?apiurl=http://localhost:8081" },
				[],
			),
		).not.toThrow();
	} finally {
		config.runtime = originalRuntime;
	}
});
