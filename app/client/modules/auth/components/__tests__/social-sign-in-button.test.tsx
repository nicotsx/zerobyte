import { afterEach, expect, test } from "vitest";
import { Toaster, toast } from "sonner";
import { HttpResponse, http, server } from "~/test/msw/server";
import { cleanup, render, screen, userEvent, waitFor } from "~/test/test-utils";

afterEach(() => {
	toast.dismiss();
	cleanup();
});

test.each(["google", "github"] as const)(
	"%s sign-in shows provider errors and lets the user retry",
	async (provider) => {
		const { SocialSignInButton } = await import("../social-sign-in-button");

		server.use(
			http.post("/api/auth/sign-in/social", async ({ request }) => {
				expect(await request.json()).toEqual({
					provider,
					callbackURL: "/volumes",
					newUserCallbackURL: "/download-recovery-key",
					errorCallbackURL: "/api/v1/auth/login-error",
				});

				return HttpResponse.json(
					{ code: "PROVIDER_ERROR", message: "Please try again later" },
					{ status: 400 },
				);
			}),
		);

		render(
			<>
				<SocialSignInButton provider={provider} />
				<Toaster />
			</>,
		);

		const providerName = provider === "google" ? "Google" : "GitHub";
		const button = screen.getByRole("button", { name: `Continue with ${providerName}` });
		await userEvent.click(button);

		expect(await screen.findByText(`${providerName} sign-in failed`)).toBeTruthy();
		expect(await screen.findByText("Please try again later")).toBeTruthy();
		await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
	},
);
