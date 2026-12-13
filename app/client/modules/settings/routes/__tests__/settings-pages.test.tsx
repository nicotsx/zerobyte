import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, expect, test, vi } from "vitest";
import { getSystemInfoQueryKey } from "~/client/api-client/@tanstack/react-query.gen";
import { TooltipProvider } from "~/client/components/ui/tooltip";
import { PermissionsProvider } from "~/client/hooks/use-permissions";
import type { AppContext } from "~/context";
import {
	PERMISSION_KEYS,
	RUNTIME_FEATURES,
	RUNTIME_FEATURE_KEYS,
	evaluatePermission,
	hasRuntimeFeature,
	type Runtime,
} from "~/lib/permission-policy";
import { currentPermissionsQueryKey, type CurrentPermissions } from "~/server/lib/functions/current-permissions";
import { cleanup, createTestQueryClient, render, screen } from "~/test/test-utils";

const { mockCurrentPermissionsQueryKey } = vi.hoisted(() => ({
	mockCurrentPermissionsQueryKey: ["current-permissions"] as const,
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useNavigate: () => vi.fn(),
	useRouter: () => ({ invalidate: vi.fn() }),
	useSearch: () => ({}),
}));

vi.mock("@tanstack/react-start", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-start")>()),
	useServerFn: (fn: unknown) => fn,
}));

vi.mock("~/server/lib/functions/current-permissions", () => ({
	currentPermissionsQueryKey: mockCurrentPermissionsQueryKey,
	getCurrentPermissions: vi.fn(),
	getCurrentPermissionsOptions: (queryFn: () => Promise<unknown>) => ({
		queryKey: mockCurrentPermissionsQueryKey,
		queryFn,
	}),
}));

import { OrganizationRecoverySettingsPage } from "../organization-recovery";
import { PreferencesSettingsPage } from "../preferences";
import { ProfileSettingsPage } from "../profile";
import { SecuritySettingsPage } from "../security";

afterEach(cleanup);

function renderAsOwner(runtime: Runtime, page: React.ReactNode) {
	const features = RUNTIME_FEATURES[runtime];
	const authSource = runtime === "desktop" ? "desktop-session" : "browser-session";
	const permissionEntries = PERMISSION_KEYS.map((permission) => {
		const result = evaluatePermission(permission, { features, instanceRole: null, orgRole: "owner", authSource });

		return [permission, result.allowed];
	});
	const featureEntries = RUNTIME_FEATURE_KEYS.map((feature) => [feature, hasRuntimeFeature(runtime, feature)]);
	const currentPermissions: CurrentPermissions = {
		activeOrganizationId: "org-1",
		permissions: Object.fromEntries(permissionEntries) as CurrentPermissions["permissions"],
		features: Object.fromEntries(featureEntries) as CurrentPermissions["features"],
	};

	const queryClient = createTestQueryClient();
	queryClient.setQueryDefaults([], { staleTime: Infinity });
	queryClient.setQueryData(currentPermissionsQueryKey, currentPermissions);
	queryClient.setQueryData(["organization-context"], {
		activeOrganization: { id: currentPermissions.activeOrganizationId, name: "Primary organization" },
	});
	queryClient.setQueryData(getSystemInfoQueryKey(), { runtime });
	queryClient.setQueryData(["passkeys"], []);

	render(
		<TooltipProvider>
			<PermissionsProvider>{page}</PermissionsProvider>
		</TooltipProvider>,
		{ queryClient, withSuspense: true },
	);
}

const user: AppContext["user"] = fromPartial({
	hasPassword: true,
	name: "Ada",
	username: "ada",
	email: "ada@example.test",
	twoFactorEnabled: false,
});

test("profile shows the account's identity", () => {
	renderAsOwner("server", <ProfileSettingsPage user={user} />);

	expect(screen.getByRole("heading", { level: 2, name: "Account details" })).toBeTruthy();
	expect(screen.getByText("ada")).toBeTruthy();
	expect(screen.getByText("ada@example.test")).toBeTruthy();
});

test("preferences offers the date and time formats", () => {
	renderAsOwner("server", <PreferencesSettingsPage />);

	expect(screen.getByLabelText("Date format")).toBeTruthy();
	expect(screen.getByLabelText("Time format")).toBeTruthy();
});

test("security groups every sign-in method on one page", () => {
	renderAsOwner("server", <SecuritySettingsPage user={user} />);

	expect(screen.getByLabelText("Current password")).toBeTruthy();
	expect(screen.getByRole("heading", { level: 2, name: "Two-factor authentication" })).toBeTruthy();
	expect(screen.getByRole("button", { name: "Enable 2FA" })).toBeTruthy();
	expect(screen.getByRole("heading", { level: 2, name: "Passkeys" })).toBeTruthy();
});

test("security hides the password form for accounts without a local password", () => {
	renderAsOwner("server", <SecuritySettingsPage user={{ ...user!, hasPassword: false }} />);

	expect(screen.queryByLabelText("Current password")).toBeNull();
	expect(screen.getByRole("heading", { level: 2, name: "Passkeys" })).toBeTruthy();
});

test.each(["server", "desktop"] as const)("recovery offers the key, config export and import on %s", (runtime) => {
	const appContext: AppContext = {
		user,
		passwordAuthSupported: runtime === "server",
		hasUsers: true,
		hasSkippedRecoveryKeyDownload: false,
	};
	renderAsOwner(runtime, <OrganizationRecoverySettingsPage appContext={appContext} />);

	expect(screen.getByRole("button", { name: "Import encrypted config" })).toBeTruthy();
	expect(screen.getByRole("button", { name: "Download recovery key" })).toBeTruthy();
	expect(screen.getByRole("button", { name: "Export encrypted config" })).toBeTruthy();
});
