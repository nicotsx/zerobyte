import { afterEach, expect, test, vi } from "vitest";
import { Toaster, toast } from "sonner";
import { HttpResponse, http, server } from "~/test/msw/server";
import { cleanup, render, screen, userEvent, waitFor } from "~/test/test-utils";

const { mockNavigate } = vi.hoisted(() => ({
	mockNavigate: vi.fn(async () => {}),
}));

vi.mock("@tanstack/react-router", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tanstack/react-router")>();

	return {
		...actual,
		useNavigate: (() => mockNavigate) as typeof actual.useNavigate,
	};
});

afterEach(() => {
	toast.dismiss();
	mockNavigate.mockClear();
	vi.restoreAllMocks();
	cleanup();
});

test.each(["google", "github"] as const)(
	"%s onboarding enrolls a password and downloads the recovery key before continuing",
	async (provider) => {
		const { DownloadRecoveryKeyPage } = await import("../download-recovery-key");
		const password = "my-recovery-password";
		const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:recovery-key");
		vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
		const requests: string[] = [];
		server.use(
			http.post("/api/v1/system/recovery-password", async ({ request }) => {
				expect(await request.json()).toEqual({ password });
				requests.push("enroll");
				return HttpResponse.json({ success: true });
			}),
			http.post("/api/v1/system/restic-password", async ({ request }) => {
				expect(await request.json()).toEqual({ password });
				requests.push("download");
				return HttpResponse.text("recovery-key");
			}),
		);

		render(
			<DownloadRecoveryKeyPage
				passwordAuthSupported
				hasPassword={false}
				recoveryProviders={[provider]}
				userId="google-user"
				runtime="server"
			/>,
		);
		expect(screen.queryByRole("button", { name: /sign in with .* again/i })).toBeNull();

		await userEvent.type(screen.getByLabelText("Create Your Recovery Password"), password);
		await userEvent.click(screen.getByRole("button", { name: "Set Password & Download Recovery Key" }));

		await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith({ to: "/volumes", replace: true }));
		expect(requests).toEqual(["enroll", "download"]);
		expect(createObjectUrl).toHaveBeenCalled();
	},
);

test.each(["google", "github"] as const)(
	"stale %s enrollment can restart OAuth from onboarding and retry a provider failure",
	async (provider) => {
		const { DownloadRecoveryKeyPage } = await import("../download-recovery-key");
		const download = vi.fn(() => HttpResponse.text("recovery-key"));
		const socialRequests: unknown[] = [];

		server.use(
			http.post("/api/v1/system/recovery-password", () =>
				HttpResponse.json({ message: "Invalid or expired session" }, { status: 401 }),
			),
			http.post("/api/v1/system/restic-password", download),
			http.post("/api/auth/sign-in/social", async ({ request }) => {
				socialRequests.push(await request.json());

				return HttpResponse.json(
					{ code: "PROVIDER_ERROR", message: "Please try again later" },
					{ status: 400 },
				);
			}),
		);

		render(
			<>
				<DownloadRecoveryKeyPage
					passwordAuthSupported
					hasPassword={false}
					recoveryProviders={[provider]}
					userId="google-user"
					runtime="server"
				/>
				<Toaster />
			</>,
		);
		expect(screen.queryByRole("button", { name: /sign in with .* again/i })).toBeNull();

		await userEvent.type(screen.getByLabelText("Create Your Recovery Password"), "my-recovery-password");
		await userEvent.click(screen.getByRole("button", { name: "Set Password & Download Recovery Key" }));

		expect(await screen.findByRole("heading", { name: "Sign in again to continue" })).toBeTruthy();
		expect(
			screen.getByText(/For your security, setting a recovery password requires a recent sign-in/),
		).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Set Password & Download Recovery Key" }).hasAttribute("disabled"),
		).toBe(true);
		expect(download).not.toHaveBeenCalled();
		expect(mockNavigate).not.toHaveBeenCalled();

		const signInAgain = screen.getByRole("button", {
			name: `Sign in with ${provider === "google" ? "Google" : "GitHub"} again`,
		});
		await userEvent.click(signInAgain);

		expect(await screen.findByText("Please try again later")).toBeTruthy();
		await waitFor(() => expect(signInAgain.hasAttribute("disabled")).toBe(false));
		await userEvent.click(signInAgain);

		await waitFor(() => expect(socialRequests).toHaveLength(2));
		expect(socialRequests).toEqual([
			{
				provider,
				callbackURL: "/download-recovery-key",
				newUserCallbackURL: "/download-recovery-key",
				errorCallbackURL: "/api/v1/auth/login-error",
			},
			{
				provider,
				callbackURL: "/download-recovery-key",
				newUserCallbackURL: "/download-recovery-key",
				errorCallbackURL: "/api/v1/auth/login-error",
			},
		]);
		expect(download).not.toHaveBeenCalled();
		expect(mockNavigate).not.toHaveBeenCalled();
	},
);

test.each(["google", "github"] as const)(
	"%s enrollment errors do not ask the user to sign in again",
	async (provider) => {
		const { DownloadRecoveryKeyPage } = await import("../download-recovery-key");
		server.use(
			http.post("/api/v1/system/recovery-password", () =>
				HttpResponse.json({ message: "Unable to save your password. Please try again." }, { status: 500 }),
			),
		);

		render(
			<>
				<DownloadRecoveryKeyPage
					passwordAuthSupported
					hasPassword={false}
					recoveryProviders={[provider]}
					userId="google-user"
					runtime="server"
				/>
				<Toaster />
			</>,
		);
		await userEvent.type(screen.getByLabelText("Create Your Recovery Password"), "my-recovery-password");
		await userEvent.click(screen.getByRole("button", { name: "Set Password & Download Recovery Key" }));

		expect(await screen.findByText("Unable to save your password. Please try again.")).toBeTruthy();
		expect(screen.queryByRole("button", { name: /sign in with .* again/i })).toBeNull();
		await waitFor(() =>
			expect(
				screen.getByRole("button", { name: "Set Password & Download Recovery Key" }).hasAttribute("disabled"),
			).toBe(false),
		);
	},
);

test("shows import warnings until the user acknowledges them", async () => {
	const { DownloadRecoveryKeyPage } = await import("../download-recovery-key");
	const warning = 'Volume "photos" uses local directory path "/mnt/photos".';
	server.use(
		http.post("/api/v1/system/config-import", () => {
			return HttpResponse.json({
				imported: {
					repositories: 1,
					volumes: 1,
					backupSchedules: 1,
					notificationDestinations: 0,
					backupScheduleMirrors: 0,
					backupScheduleNotifications: 0,
				},
				warnings: [warning],
			});
		}),
	);

	render(
		<DownloadRecoveryKeyPage
			passwordAuthSupported
			hasPassword
			recoveryProviders={[]}
			userId="user-1"
			runtime="server"
		/>,
	);

	const importLink = screen.getByText("Import configuration");
	const importDetails = importLink.closest("details");
	if (!importDetails) {
		throw new Error("Expected import controls to be inside a disclosure");
	}
	expect(importDetails.open).toBe(false);
	await userEvent.click(importLink);
	expect(importDetails.open).toBe(true);

	const file = new File(["encrypted configuration"], "config.zbex", { type: "text/plain" });
	await userEvent.upload(screen.getByLabelText("Encrypted export file"), file);
	await userEvent.type(screen.getByLabelText("Export passphrase"), "long-enough-export-passphrase");
	await userEvent.click(screen.getByRole("button", { name: "Import" }));

	expect(await screen.findByRole("heading", { name: "Configuration imported" })).toBeTruthy();
	expect(screen.getByText(/not backup data/i)).toBeTruthy();
	expect(screen.getByText(warning)).toBeTruthy();
	expect(mockNavigate).not.toHaveBeenCalled();

	await userEvent.click(screen.getByRole("button", { name: "I understand, continue" }));
	expect(mockNavigate).toHaveBeenCalledWith({ to: "/volumes", replace: true });
});

test("shared onboarding does not offer configuration import", async () => {
	const { DownloadRecoveryKeyPage } = await import("../download-recovery-key");
	render(
		<DownloadRecoveryKeyPage
			configurationImportAllowed={false}
			passwordAuthSupported
			hasPassword={false}
			recoveryProviders={["google"]}
			userId="tenant"
			runtime="server"
		/>,
	);

	expect(screen.getByLabelText("Create Your Recovery Password")).toBeTruthy();
	expect(screen.queryByText("Import configuration")).toBeNull();
});
