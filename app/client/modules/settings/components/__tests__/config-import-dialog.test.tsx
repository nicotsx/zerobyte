import { afterEach, expect, test, vi } from "vitest";
import { PermissionsProvider } from "~/client/hooks/use-permissions";
import { CONFIG_TRANSFER_MAX_FILE_BYTES, CONFIG_TRANSFER_PASSPHRASE_MAX_LENGTH } from "~/lib/config-transfer";
import { PERMISSION_KEYS, RUNTIME_FEATURE_KEYS, evaluatePermission, hasRuntimeFeature } from "~/lib/permission-policy";
import { currentPermissionsQueryKey, type CurrentPermissions } from "~/server/lib/functions/current-permissions";
import { HttpResponse, http, server } from "~/test/msw/server";
import { act, cleanup, createTestQueryClient, fireEvent, render, screen, userEvent, waitFor } from "~/test/test-utils";
import { ConfigImportDialog } from "../config-import-dialog";

const { getPermissions, getOrganizationContext } = vi.hoisted(() => ({
	getPermissions: vi.fn(),
	getOrganizationContext: vi.fn(),
}));

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));

vi.mock("~/server/lib/functions/current-permissions", () => ({
	currentPermissionsQueryKey: ["current-permissions"],
	getCurrentPermissions: getPermissions,
	getCurrentPermissionsOptions: (queryFn: () => Promise<unknown>) => ({
		queryKey: ["current-permissions"],
		queryFn,
	}),
}));

vi.mock("~/server/lib/functions/organization-context", () => ({ getOrganizationContext }));

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

const successResponse = (warnings: string[] = []) =>
	HttpResponse.json({
		imported: {
			repositories: 1,
			volumes: 1,
			backupSchedules: 1,
			notificationDestinations: 0,
			backupScheduleMirrors: 0,
			backupScheduleNotifications: 0,
		},
		warnings,
	});

function renderDialog(orgRole = "owner", instanceRole = "user") {
	const features = Object.fromEntries(
		RUNTIME_FEATURE_KEYS.map((feature) => [feature, hasRuntimeFeature("server", feature)]),
	) as CurrentPermissions["features"];

	const context = { runtime: "server", orgRole, instanceRole, authSource: "browser-session", features } as const;
	const permissions = Object.fromEntries(
		PERMISSION_KEYS.map((permission) => [permission, evaluatePermission(permission, context).allowed]),
	) as CurrentPermissions["permissions"];

	const queryClient = createTestQueryClient();
	const currentPermissions = { activeOrganizationId: "org-1", permissions, features };

	queryClient.setQueryDefaults([], { staleTime: Infinity });
	queryClient.setQueryData(currentPermissionsQueryKey, currentPermissions);
	getPermissions.mockResolvedValue(currentPermissions);

	const organizationContext = { activeOrganization: { id: "org-1", name: "Primary organization" } };
	queryClient.setQueryData(["organization-context"], organizationContext);
	getOrganizationContext.mockResolvedValue(organizationContext);

	render(
		<PermissionsProvider>
			<ConfigImportDialog />
		</PermissionsProvider>,
		{ queryClient, withSuspense: true },
	);
	return {
		setOrganization: (id: string, name: string) => {
			const nextPermissions = { ...currentPermissions, activeOrganizationId: id };
			const nextContext = { activeOrganization: { id, name } };

			getPermissions.mockResolvedValue(nextPermissions);
			getOrganizationContext.mockResolvedValue(nextContext);
			act(() => {
				queryClient.setQueryData(currentPermissionsQueryKey, nextPermissions);
				queryClient.setQueryData(["organization-context"], nextContext);
			});
		},
	};
}

async function openDialog() {
	renderDialog();
	await userEvent.click(screen.getByRole("button", { name: "Import encrypted config" }));
}

async function fillImport(file = new File(["encrypted-export"], "config.zbex"), passphrase = "export-passphrase") {
	// Ignore the picker filter so invalid files can exercise validation too.
	const uploader = userEvent.setup({ applyAccept: false });
	await uploader.upload(screen.getByLabelText("Encrypted export file (.zbex)"), file);
	// Browser input boundary also exercises programmatic values exceeding maxLength.
	fireEvent.change(screen.getByLabelText("Export passphrase"), { target: { value: passphrase } });
	await userEvent.type(screen.getByLabelText(/Type ERASE AND IMPORT/), "ERASE AND IMPORT");
}

const importButton = () => screen.getByRole("button", { name: "Erase and import" });

test.each(["env://backup-passphrase", "file://backup-passphrase"])("masks literal passphrase %s", async (value) => {
	await openDialog();
	const input = screen.getByLabelText("Export passphrase");
	fireEvent.change(input, { target: { value } });

	expect(input).toHaveProperty("type", "password");
	await userEvent.click(screen.getByRole("button", { name: "Show secret" }));
	expect(input).toHaveProperty("type", "text");
	expect(input).toHaveProperty("value", value);
});

test.each(["owner", "admin"])("allows organization %s to import without instance-admin privileges", (role) => {
	renderDialog(role);
	expect(screen.getByRole("button", { name: "Import encrypted config" })).toBeTruthy();
});

test.each(["admin", "user"])("hides import for organization members with instance role %s", (instanceRole) => {
	renderDialog("member", instanceRole);
	expect(screen.queryByRole("button", { name: "Import encrypted config" })).toBeNull();
});

test("requires deliberate confirmation and Enter in an input cannot import", async () => {
	const requests = vi.fn(() => successResponse());
	server.use(http.post("/api/v1/system/config-import", requests));
	await openDialog();

	expect(
		screen.getByText("This permanently erases the current configuration, task history, and recovery key."),
	).toBeTruthy();
	expect(screen.getByText(/Export your configuration and download your recovery key/)).toBeTruthy();
	expect(screen.getByText(/Backups and source files stay in place/)).toBeTruthy();
	expect(screen.getByText(/Stop active tasks and unmount network volumes/)).toBeTruthy();
	expect(importButton().hasAttribute("disabled")).toBe(true);
	await fillImport();
	await userEvent.keyboard("{Enter}");
	expect(requests).not.toHaveBeenCalled();
	expect(screen.getByRole("dialog")).toBeTruthy();
});

test("imports with explicit replacement and keeps returned warnings visible after success", async () => {
	const received = vi.fn();
	server.use(
		http.post("/api/v1/system/config-import", async ({ request }) => {
			received(await request.json());
			return successResponse(["Local repository /backups needs review.", "Schedule Daily was disabled."]);
		}),
	);
	await openDialog();
	await fillImport();
	await userEvent.click(importButton());

	expect(await screen.findByText("Configuration imported for Primary organization")).toBeTruthy();
	expect(received).toHaveBeenCalledExactlyOnceWith({
		encryptedConfig: "encrypted-export",
		exportPassphrase: "export-passphrase",
		replaceExisting: true,
		expectedOrganizationId: "org-1",
	});
	expect(screen.getByText("Local repository /backups needs review.")).toBeTruthy();
	expect(screen.getByText("Schedule Daily was disabled.")).toBeTruthy();
	expect(screen.queryByRole("dialog")).toBeNull();
	await userEvent.click(screen.getByRole("button", { name: "Import encrypted config" }));
	expect((screen.getByLabelText("Export passphrase") as HTMLInputElement).value).toBe("");
	expect((screen.getByLabelText("Encrypted export file (.zbex)") as HTMLInputElement).files?.length).toBe(0);
	await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
	expect(screen.getByText("Schedule Daily was disabled.")).toBeTruthy();
});

test.each(["Cancel", "Escape"])("%s closes without importing and clears secrets and file", async (action) => {
	const requests = vi.fn(() => successResponse());
	server.use(http.post("/api/v1/system/config-import", requests));
	await openDialog();
	await fillImport();

	if (action === "Escape") {
		await userEvent.keyboard("{Escape}");
	} else {
		await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
	}

	expect(screen.queryByRole("dialog")).toBeNull();
	expect(requests).not.toHaveBeenCalled();
	await userEvent.click(screen.getByRole("button", { name: "Import encrypted config" }));
	expect((screen.getByLabelText("Export passphrase") as HTMLInputElement).value).toBe("");
	expect((screen.getByLabelText("Encrypted export file (.zbex)") as HTMLInputElement).files?.length).toBe(0);
	expect(importButton().hasAttribute("disabled")).toBe(true);
});

test.each([
	{ fileName: "config.txt", size: 20, passphrase: "export-passphrase", error: /Choose an encrypted/ },
	{
		fileName: "config.zbex",
		size: CONFIG_TRANSFER_MAX_FILE_BYTES + 1,
		passphrase: "export-passphrase",
		error: /too large/,
	},
	{ fileName: "config.zbex", size: 20, passphrase: "short", error: /between 12 and 256/ },
	{
		fileName: "config.zbex",
		size: 20,
		passphrase: "a".repeat(CONFIG_TRANSFER_PASSPHRASE_MAX_LENGTH + 1),
		error: /between 12 and 256/,
	},
])(
	"rejects $fileName of $size bytes with invalid input before importing",
	async ({ fileName, size, passphrase, error }) => {
		const requests = vi.fn(() => successResponse());
		server.use(http.post("/api/v1/system/config-import", requests));
		await openDialog();
		await fillImport(new File([new Uint8Array(size)], fileName), passphrase);
		await userEvent.click(importButton());

		expect(screen.getByText(error)).toBeTruthy();
		expect(requests).not.toHaveBeenCalled();
	},
);

test("locks cancellation and duplicate actions throughout file reading and the request", async () => {
	const read = Promise.withResolvers<string>();
	const response = Promise.withResolvers<Response>();
	const requests = vi.fn(() => response.promise);
	server.use(http.post("/api/v1/system/config-import", requests));
	const file = new File(["encrypted-export"], "config.zbex");
	vi.spyOn(file, "text").mockReturnValue(read.promise);
	await openDialog();
	await fillImport(file);
	await userEvent.click(importButton());

	expect(importButton().hasAttribute("disabled")).toBe(true);
	expect(screen.getByRole("button", { name: "Cancel" }).hasAttribute("disabled")).toBe(true);
	expect((screen.getByLabelText("Encrypted export file (.zbex)") as HTMLInputElement).disabled).toBe(true);
	expect((screen.getByLabelText("Export passphrase") as HTMLInputElement).disabled).toBe(true);
	await userEvent.keyboard("{Escape}");
	await userEvent.click(importButton());
	expect(screen.getByRole("dialog")).toBeTruthy();
	expect(requests).not.toHaveBeenCalled();
	read.resolve("encrypted-export");
	await waitFor(() => expect(requests).toHaveBeenCalledTimes(1));
	await userEvent.keyboard("{Escape}");
	expect(screen.getByRole("dialog")).toBeTruthy();
	response.resolve(successResponse());
	expect(await screen.findByText("Configuration imported for Primary organization")).toBeTruthy();
});

test("shows readable file errors and requires fresh confirmation before retrying", async () => {
	const file = new File(["encrypted-export"], "config.zbex");
	vi.spyOn(file, "text").mockRejectedValue(new Error("The selected file could not be read."));
	await openDialog();
	await fillImport(file);
	await userEvent.click(importButton());

	expect(await screen.findByText("The selected file could not be read.")).toBeTruthy();
	expect(screen.getByText("Configuration was not imported")).toBeTruthy();
	expect(importButton().hasAttribute("disabled")).toBe(true);
	expect(screen.getByRole("button", { name: "Cancel" }).hasAttribute("disabled")).toBe(false);
});

test("shows server rejection and allows a deliberately confirmed retry", async () => {
	server.use(
		http.post("/api/v1/system/config-import", () =>
			HttpResponse.json({ message: "Stop active tasks before importing." }, { status: 409 }),
		),
	);
	await openDialog();
	await fillImport();
	await userEvent.click(importButton());

	expect(await screen.findByText("Stop active tasks before importing.")).toBeTruthy();
	expect(importButton().hasAttribute("disabled")).toBe(true);
	expect(
		screen.getByText("This permanently erases the current configuration, task history, and recovery key."),
	).toBeTruthy();
	server.use(http.post("/api/v1/system/config-import", () => successResponse()));
	await userEvent.type(screen.getByLabelText(/Type ERASE AND IMPORT/), "ERASE AND IMPORT");
	await waitFor(() => expect(importButton().hasAttribute("disabled")).toBe(false));
	await userEvent.click(importButton());
	expect(await screen.findByText("Configuration imported for Primary organization")).toBeTruthy();
});

test("requires an export file before importing", async () => {
	const requests = vi.fn(() => successResponse());
	server.use(http.post("/api/v1/system/config-import", requests));
	await openDialog();
	await userEvent.type(screen.getByLabelText(/Type ERASE AND IMPORT/), "ERASE AND IMPORT");
	await userEvent.click(importButton());

	expect(screen.getByText("Choose an encrypted Zerobyte export file (.zbex).")).toBeTruthy();
	expect(requests).not.toHaveBeenCalled();
});

test.each([12, 256])("accepts a passphrase at the %s-character boundary", async (length) => {
	server.use(http.post("/api/v1/system/config-import", () => successResponse()));
	await openDialog();
	await fillImport(new File(["encrypted-export"], "config.zbex"), "a".repeat(length));
	await userEvent.click(importButton());

	expect(await screen.findByText("Configuration imported for Primary organization")).toBeTruthy();
});

test("keeps the opening target through file reading and surfaces a cross-tab organization mismatch", async () => {
	const read = Promise.withResolvers<string>();
	const received = vi.fn();
	server.use(
		http.post("/api/v1/system/config-import", async ({ request }) => {
			received(await request.json());
			return HttpResponse.json(
				{ message: "The active organization changed. Reopen the import dialog and try again." },
				{ status: 409 },
			);
		}),
	);
	const { setOrganization } = renderDialog();
	await userEvent.click(screen.getByRole("button", { name: "Import encrypted config" }));
	const file = new File(["encrypted-export"], "config.zbex");
	vi.spyOn(file, "text").mockReturnValue(read.promise);
	await fillImport(file);
	await userEvent.click(importButton());

	// A name refresh must not change the identity or named consent captured when opening.
	setOrganization("org-1", "Renamed organization");
	expect(screen.getByRole("heading", { name: "Replace configuration for Primary organization?" })).toBeTruthy();
	expect(screen.getByLabelText("Type ERASE AND IMPORT to confirm")).toBeTruthy();
	read.resolve("encrypted-export");

	expect(
		await screen.findByText("The active organization changed. Reopen the import dialog and try again."),
	).toBeTruthy();
	expect(received).toHaveBeenCalledExactlyOnceWith({
		encryptedConfig: "encrypted-export",
		exportPassphrase: "export-passphrase",
		replaceExisting: true,
		expectedOrganizationId: "org-1",
	});
	expect((screen.getByLabelText("Encrypted export file (.zbex)") as HTMLInputElement).files?.[0]).toBe(file);
	expect(screen.getByLabelText("Export passphrase")).toHaveProperty("value", "export-passphrase");
	expect(screen.getByLabelText(/Type ERASE AND IMPORT/)).toHaveProperty("value", "");
	expect(importButton().hasAttribute("disabled")).toBe(true);
});

test("switching organizations discards the old draft and consent", async () => {
	const requests = vi.fn(() => successResponse());
	server.use(http.post("/api/v1/system/config-import", requests));
	const { setOrganization } = renderDialog();
	await userEvent.click(screen.getByRole("button", { name: "Import encrypted config" }));
	await fillImport();

	setOrganization("org-2", "Secondary organization");
	await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	await userEvent.click(screen.getByRole("button", { name: "Import encrypted config" }));
	expect(screen.getByText("Replace configuration for Secondary organization?")).toBeTruthy();
	expect(screen.getByLabelText("Export passphrase")).toHaveProperty("value", "");
	expect((screen.getByLabelText("Encrypted export file (.zbex)") as HTMLInputElement).files?.length).toBe(0);
	expect(screen.getByLabelText(/Type ERASE AND IMPORT/)).toHaveProperty("value", "");
	expect(importButton().hasAttribute("disabled")).toBe(true);
	expect(requests).not.toHaveBeenCalled();
});

test("success warnings remain scoped to the organization that imported", async () => {
	server.use(http.post("/api/v1/system/config-import", () => successResponse(["Schedule Daily was disabled."])));
	const { setOrganization } = renderDialog();
	await userEvent.click(screen.getByRole("button", { name: "Import encrypted config" }));
	await fillImport();
	await userEvent.click(importButton());
	expect(await screen.findByText("Configuration imported for Primary organization")).toBeTruthy();
	expect(screen.getByText("Schedule Daily was disabled.")).toBeTruthy();

	setOrganization("org-2", "Secondary organization");
	await waitFor(() => expect(screen.queryByText("Schedule Daily was disabled.")).toBeNull());
	expect(screen.queryByText(/Configuration imported for/)).toBeNull();
	setOrganization("org-1", "Primary organization");
	await waitFor(() => expect(screen.queryByText("Schedule Daily was disabled.")).toBeNull());
});

test("an organization switch during file reading cannot import into the new organization or show its result there", async () => {
	const read = Promise.withResolvers<string>();
	const received = vi.fn();
	server.use(
		http.post("/api/v1/system/config-import", async ({ request }) => {
			received(await request.json());
			return successResponse(["Old organization warning."]);
		}),
	);
	const { setOrganization } = renderDialog();
	await userEvent.click(screen.getByRole("button", { name: "Import encrypted config" }));
	const file = new File(["encrypted-export"], "config.zbex");
	vi.spyOn(file, "text").mockReturnValue(read.promise);
	await fillImport(file);
	await userEvent.click(importButton());

	setOrganization("org-2", "Secondary organization");
	await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	read.resolve("encrypted-export");
	await waitFor(() =>
		expect(received).toHaveBeenCalledExactlyOnceWith({
			encryptedConfig: "encrypted-export",
			exportPassphrase: "export-passphrase",
			replaceExisting: true,
			expectedOrganizationId: "org-1",
		}),
	);
	expect(screen.queryByText("Old organization warning.")).toBeNull();
	expect(screen.queryByText(/Configuration imported for/)).toBeNull();
	await userEvent.click(screen.getByRole("button", { name: "Import encrypted config" }));
	expect(screen.getByLabelText("Export passphrase")).toHaveProperty("value", "");
	expect(screen.getByLabelText(/Type ERASE AND IMPORT/)).toHaveProperty("value", "");
});
