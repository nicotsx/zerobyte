import { afterEach, expect, test, vi } from "vitest";
import { Toaster, toast } from "sonner";
import { Card } from "~/client/components/ui/card";
import { INSTANCE_SOCIAL_PROVIDER_NAMES } from "~/lib/instance-social-providers";
import { HttpResponse, http, server } from "~/test/msw/server";
import { cleanup, createTestQueryClient, render, screen, userEvent, waitFor } from "~/test/test-utils";

const { search, getAccounts } = vi.hoisted(() => ({
	search: vi.fn(() => ({})),
	getAccounts: vi.fn<() => Promise<{ provider: string; linked: boolean }[]>>(),
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useSearch: search,
}));

vi.mock("@tanstack/react-start", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-start")>()),
	useServerFn: (fn: unknown) => fn,
}));

vi.mock("~/server/lib/functions/linked-social-accounts", () => ({
	getLinkedSocialAccounts: getAccounts,
}));

async function renderAccounts(providers: string[] = ["google"], linked: string[] = []) {
	const { LinkedAccountsSection } = await import("../linked-accounts-section");
	getAccounts.mockResolvedValue(providers.map((provider) => ({ provider, linked: linked.includes(provider) })));
	const queryClient = createTestQueryClient();

	return render(
		<>
			<Card>
				<LinkedAccountsSection />
			</Card>
			<Toaster />
		</>,
		{ queryClient },
	);
}

afterEach(() => {
	cleanup();
	toast.dismiss();
	search.mockReturnValue({});
	window.location.href = "http://localhost:3000";
});

test("hides account linking when the instance has no enabled social provider", async () => {
	await renderAccounts([]);
	await waitFor(() => expect(getAccounts).toHaveBeenCalled());
	expect(screen.queryByText("Linked accounts")).toBeNull();
	expect(screen.queryByRole("button", { name: "Link Google" })).toBeNull();
});

test.each(["google", "github"] as const)(
	"shows an already linked %s account without offering to link it again",
	async (provider) => {
		await renderAccounts([provider], [provider]);

		expect(await screen.findByText("Linked")).toBeTruthy();
		expect(screen.queryByRole("button", { name: `Link ${INSTANCE_SOCIAL_PROVIDER_NAMES[provider]}` })).toBeNull();
	},
);

test.each(["google", "github"] as const)(
	"%s linking errors let users retry and redirect to provider authorization",
	async (provider) => {
		const name = INSTANCE_SOCIAL_PROVIDER_NAMES[provider];
		const authorizationUrl =
			provider === "google"
				? "https://accounts.google.com/o/oauth2/v2/auth?state=test-state"
				: "https://github.com/login/oauth/authorize?state=test-state";
		let attempts = 0;
		server.use(
			http.post("/api/auth/link-social", async ({ request }) => {
				expect(await request.json()).toEqual({
					provider,
					callbackURL: "/settings/security",
					errorCallbackURL: "/settings/security?socialLink=error",
				});
				attempts++;

				return attempts === 1
					? HttpResponse.json({ message: "Sign in again before linking" }, { status: 401 })
					: HttpResponse.json({
							redirect: true,
							url: authorizationUrl,
						});
			}),
		);
		await renderAccounts([provider]);
		const button = await screen.findByRole("button", { name: `Link ${name}` });
		await userEvent.click(button);

		expect(await screen.findByText(`Failed to link ${name}`)).toBeTruthy();
		expect(await screen.findByText("Sign in again before linking")).toBeTruthy();
		await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
		await userEvent.click(button);

		await waitFor(() => expect(window.location.href).toBe(authorizationUrl));
	},
);

test("a failed OAuth callback displays a useful linking error in personal settings", async () => {
	search.mockReturnValue({ socialLink: "error", error: "email_does_not_match" });
	await renderAccounts();

	expect((await screen.findByRole("alert")).textContent).toContain("Account linking failed");
	expect(await screen.findByRole("button", { name: "Link Google" })).toBeTruthy();
});

test("a linking error remains visible if the instance disabled all providers during authorization", async () => {
	search.mockReturnValue({ socialLink: "error" });
	await renderAccounts([]);

	expect(screen.getByRole("alert").textContent).toContain("Account linking failed");
	expect(screen.queryByRole("button", { name: "Link Google" })).toBeNull();
});

test("failed account loading can be retried without offering duplicate links", async () => {
	getAccounts.mockRejectedValueOnce(new Error("Unavailable"));
	await renderAccounts(["google"], ["google"]);

	expect(await screen.findByText("Could not load linked accounts.")).toBeTruthy();
	expect(screen.queryByRole("button", { name: "Link Google" })).toBeNull();
	await userEvent.click(screen.getByRole("button", { name: "Retry" }));
	expect(await screen.findByText("Linked")).toBeTruthy();
});

test("offers linking only for enabled, unlinked providers", async () => {
	await renderAccounts(["google", "github"], ["google"]);

	expect(await screen.findByRole("button", { name: "Link GitHub" })).toBeTruthy();
	expect(screen.queryByRole("button", { name: "Link Google" })).toBeNull();
	expect(screen.getByText("Linked")).toBeTruthy();
});
