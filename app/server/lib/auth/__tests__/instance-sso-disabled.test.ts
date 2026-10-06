import { expect, test } from "vitest";
import { createApp } from "~/server/app";
import { config } from "~/server/core/config";
import { db } from "~/server/db/db";

test.each(["google", "github"] as const)(
	"%s authentication is unavailable with the default instance configuration",
	async (provider) => {
		const providerConfig = provider === "google" ? config.googleSso : config.githubSso;
		expect(providerConfig.enabled).toBe(false);
		expect(providerConfig.allowSignup).toBe(false);

		const response = await createApp().request(`${config.baseUrl}/api/auth/sign-in/social`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: config.baseUrl },
			body: JSON.stringify({ provider, callbackURL: "/volumes" }),
		});

		expect(response.status).toBe(404);
		expect(await db.query.usersTable.findMany()).toHaveLength(0);
		expect(await db.query.organization.findMany()).toHaveLength(0);
	},
);
