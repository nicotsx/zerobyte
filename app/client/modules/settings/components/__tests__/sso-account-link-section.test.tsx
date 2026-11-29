import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { afterEach, expect, test } from "vitest";
import { cleanup, createTestQueryClient, render, screen, userEvent, within } from "~/test/test-utils";
import { http, HttpResponse, server } from "~/test/msw/server";
import { getSsoAccountLinkProvidersOptions } from "~/client/api-client/@tanstack/react-query.gen";
import { ssoLinkOutcomeSchema } from "~/lib/sso-link-outcome";
import { z } from "zod";
import { SsoAccountLinkSection } from "../sso-account-link-section";

afterEach(cleanup);

function renderSection(initialPath: string, queryClient = createTestQueryClient()) {
	const root = createRootRoute();
	const dashboard = createRoute({ getParentRoute: () => root, id: "(dashboard)" });
	const settings = createRoute({ getParentRoute: () => dashboard, path: "settings" });
	const security = createRoute({
		getParentRoute: () => settings,
		path: "security",
		validateSearch: z.object({ ssoLink: ssoLinkOutcomeSchema.optional() }),
		component: SsoAccountLinkSection,
	});
	const routeTree = root.addChildren([dashboard.addChildren([settings.addChildren([security])])]);
	const router = createRouter({
		routeTree,
		history: createMemoryHistory({ initialEntries: [initialPath] }),
	});

	render(<RouterProvider router={router} />, { queryClient });
}

async function renderFailure(code?: string, description?: string) {
	const search = new URLSearchParams({ ssoLink: JSON.stringify({ kind: "failed", code, description }) });
	const queryClient = createTestQueryClient();
	const { queryKey } = getSsoAccountLinkProvidersOptions();
	queryClient.setQueryDefaults(queryKey, { staleTime: Infinity });
	queryClient.setQueryData(queryKey, []);
	renderSection(`/settings/security?${search}`, queryClient);

	return within(await screen.findByRole("alert"));
}

test.each([
	'"account error"',
	'{ "reason": "configuration" }',
	'Provider returned <a href="https://example.test">details</a>.',
])("preserves the diagnostic text through the real router: %s", async (description) => {
	const alert = await renderFailure("500", description);

	expect(alert.getByText("SSO linking failed. Start a new link and try again.")).toBeTruthy();
	expect(alert.getByText("500")).toBeTruthy();
	expect(alert.getByText(description).textContent).toBe(description);
	expect(alert.queryByRole("link")).toBeNull();
});

test("shows the actionable message for a recognized callback error", async () => {
	const alert = await renderFailure("EMAIL_NOT_VERIFIED", "Provider diagnostics");

	expect(alert.getByText("Verify your email at the identity provider before linking.")).toBeTruthy();
	expect(alert.queryByText("Provider diagnostics")).toBeNull();
});

test("shows only the fallback if the callback contains no diagnostics", async () => {
	const alert = await renderFailure();

	expect(alert.getByText("SSO linking failed. Start a new link and try again.")).toBeTruthy();
	expect(alert.queryByText("Error code")).toBeNull();
	expect(alert.queryByText("Error description")).toBeNull();
});

test("explains why the only sign-in method cannot be unlinked", async () => {
	const providerId = "pocket-id";
	const message = "Add another sign-in method before unlinking this provider.";
	server.use(
		http.get("/api/v1/auth/sso-account-links", () =>
			HttpResponse.json([{ providerId, issuer: "https://issuer.example.com", linked: true }]),
		),
		http.delete("/api/v1/auth/sso-account-links/providers/pocket-id", () =>
			HttpResponse.json({ message }, { status: 409 }),
		),
	);

	renderSection("/settings/security");
	await userEvent.click(await screen.findByRole("button", { name: "Unlink pocket-id" }));
	const dialog = within(screen.getByRole("alertdialog", { name: "Unlink pocket-id?" }));
	await userEvent.click(dialog.getByRole("button", { name: "Unlink provider" }));

	expect((await dialog.findByRole("alert")).textContent).toBe(message);

	await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
	expect(screen.getByText("Linked")).toBeTruthy();
});
