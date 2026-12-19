import { afterEach, describe, expect, test } from "vitest";
import { config } from "~/server/core/config";
import type { AuthMiddlewareContext } from "~/server/lib/auth";
import { validateSsoProviderId } from "../validate-provider-id";

function createContext(path: string, body: Record<string, unknown> = {}): AuthMiddlewareContext {
	return {
		path,
		body,
		query: {},
		headers: new Headers(),
		request: new Request(`http://localhost:3000${path}`),
		params: {},
		method: "POST",
		context: {} as AuthMiddlewareContext["context"],
	} as AuthMiddlewareContext;
}

describe("validateSsoProviderId", () => {
	afterEach(() => {
		config.googleSso.enabled = false;
		config.githubSso.enabled = false;
	});

	test.each(["google", "github"] as const)(
		"allows unclaimed %s while disabled and reserves it while instance-wide sign-in is enabled",
		async (provider) => {
			const ctx = createContext("/sso/register", { providerId: provider });
			const providerConfig = provider === "google" ? config.googleSso : config.githubSso;
			providerConfig.enabled = false;
			await expect(validateSsoProviderId(ctx)).resolves.toBeUndefined();

			providerConfig.enabled = true;
			await expect(validateSsoProviderId(ctx)).rejects.toThrow("reserved");
		},
	);

	test("allows non-reserved provider id", async () => {
		const ctx = createContext("/sso/register", { providerId: "acme-oidc" });

		await expect(validateSsoProviderId(ctx)).resolves.toBeUndefined();
	});

	test("rejects reserved credential provider id", async () => {
		const ctx = createContext("/sso/register", {
			providerId: "credential",
		});

		await expect(validateSsoProviderId(ctx)).rejects.toThrow("reserved");
	});

	test("rejects reserved credentials provider id case-insensitively", async () => {
		const ctx = createContext("/sso/register", {
			providerId: " Credential ",
		});

		await expect(validateSsoProviderId(ctx)).rejects.toThrow("reserved");
	});

	test("skips validation outside register endpoint", async () => {
		const ctx = createContext("/sign-in/sso", { providerId: "credential" });

		await expect(validateSsoProviderId(ctx)).resolves.toBeUndefined();
	});
});
