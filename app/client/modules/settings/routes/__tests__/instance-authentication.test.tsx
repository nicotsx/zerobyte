import { afterEach, expect, test, vi } from "vitest";
import { PermissionsProvider } from "~/client/hooks/use-permissions";
import { PERMISSION_KEYS, RUNTIME_FEATURE_KEYS } from "~/lib/permission-policy";
import { HttpResponse, http, server } from "~/test/msw/server";
import { cleanup, createTestQueryClient, render, screen, userEvent, waitFor } from "~/test/test-utils";

vi.mock("@tanstack/react-start", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-start")>()),
	useServerFn: (fn: unknown) => fn,
}));

vi.mock("~/server/lib/functions/current-permissions", () => ({
	getCurrentPermissions: vi.fn(),
	getCurrentPermissionsOptions: (queryFn: () => Promise<unknown>) => ({ queryKey: ["current-permissions"], queryFn }),
}));

import { InstanceAuthenticationSettingsPage } from "../instance-authentication";

afterEach(() => cleanup());

function renderSettings() {
	const queryClient = createTestQueryClient();
	queryClient.setQueryData(["current-permissions"], {
		activeOrganizationId: null,
		permissions: Object.fromEntries(
			PERMISSION_KEYS.map((key) => [key, key === "passwordLogin.manage" || key === "registration.manage"]),
		),
		features: Object.fromEntries(RUNTIME_FEATURE_KEYS.map((key) => [key, true])),
	});

	return render(
		<PermissionsProvider>
			<InstanceAuthenticationSettingsPage />
		</PermissionsProvider>,
		{ queryClient, withSuspense: true },
	);
}

test.each([true, false])(
	"env value %s locks both switches and exposes the forcing variables in tooltips",
	async (value) => {
		const updates: unknown[] = [];
		server.use(
			http.get("/api/v1/system/registration-status", () =>
				HttpResponse.json({ enabled: value, forcedByEnvironment: true }),
			),
			http.get("/api/v1/system/password-login-status", () =>
				HttpResponse.json({ disabled: value, forcedByEnvironment: true }),
			),
			http.put("/api/v1/system/:setting", async ({ request }) => {
				updates.push(await request.json());
				return HttpResponse.json({});
			}),
		);
		renderSettings();

		const registrations = await screen.findByRole("switch", { name: "New user registrations" });
		const passwordLogin = screen.getByRole("switch", { name: "Password login" });
		expect(registrations.hasAttribute("disabled")).toBe(true);
		expect(passwordLogin.hasAttribute("disabled")).toBe(true);
		expect(registrations.getAttribute("aria-checked")).toBe(String(value));
		expect(passwordLogin.getAttribute("aria-checked")).toBe(String(!value));

		const registrationOverride = screen.getByRole("button", {
			name: `Controlled by ENABLE_REGISTRATIONS=${value}`,
		});
		await userEvent.hover(registrationOverride);
		expect((await screen.findByRole("tooltip")).textContent).toContain(`ENABLE_REGISTRATIONS=${value}`);
		await userEvent.unhover(registrationOverride);
		await userEvent.hover(screen.getByRole("button", { name: `Controlled by DISABLE_PASSWORD_LOGIN=${value}` }));
		expect((await screen.findByRole("tooltip")).textContent).toContain(`DISABLE_PASSWORD_LOGIN=${value}`);
		await userEvent.unhover(screen.getByRole("button", { name: `Controlled by DISABLE_PASSWORD_LOGIN=${value}` }));
		await userEvent.tab();
		await waitFor(() => expect(screen.getByRole("tooltip").textContent).toContain(`ENABLE_REGISTRATIONS=${value}`));

		await userEvent.click(registrations);
		await userEvent.click(passwordLogin);
		expect(updates).toEqual([]);
	},
);

test("settings stay editable without env overrides and password disable still requires confirmation", async () => {
	const registrationUpdates: boolean[] = [];
	const passwordUpdates: boolean[] = [];
	server.use(
		http.get("/api/v1/system/registration-status", () =>
			HttpResponse.json({ enabled: registrationUpdates.at(-1) ?? false, forcedByEnvironment: false }),
		),
		http.get("/api/v1/system/password-login-status", () =>
			HttpResponse.json({ disabled: passwordUpdates.at(-1) ?? false, forcedByEnvironment: false }),
		),
		http.put("/api/v1/system/registration-status", async ({ request }) => {
			const body = (await request.json()) as { enabled: boolean };
			registrationUpdates.push(body.enabled);
			return HttpResponse.json({ ...body, forcedByEnvironment: false });
		}),
		http.put("/api/v1/system/password-login-status", async ({ request }) => {
			const body = (await request.json()) as { disabled: boolean };
			passwordUpdates.push(body.disabled);
			return HttpResponse.json({ ...body, forcedByEnvironment: false });
		}),
	);
	renderSettings();

	const registrations = await screen.findByRole("switch", { name: "New user registrations" });
	const passwordLogin = screen.getByRole("switch", { name: "Password login" });
	expect(registrations.hasAttribute("disabled")).toBe(false);
	expect(passwordLogin.hasAttribute("disabled")).toBe(false);
	await userEvent.click(registrations);
	await waitFor(() => expect(registrations.getAttribute("aria-checked")).toBe("true"));

	await userEvent.click(passwordLogin);
	expect(await screen.findByRole("alertdialog")).toBeTruthy();
	expect(passwordUpdates).toEqual([]);
	await userEvent.click(screen.getByRole("button", { name: "Disable password login" }));
	await waitFor(() => expect(passwordLogin.getAttribute("aria-checked")).toBe("false"));
	expect(registrationUpdates).toEqual([true]);
	expect(passwordUpdates).toEqual([true]);
});
