import { describe, expect, test } from "vitest";
import {
	PERMISSION_KEYS,
	RUNTIME_FEATURES,
	evaluatePermission,
	type Permission,
	type PermissionPolicyContext,
	type Runtime,
} from "~/lib/permission-policy";
import {
	findSettingsPageByPath,
	getDefaultSettingsPage,
	getVisibleSettingsGroups,
	isSettingsPageVisible,
	resolveLegacySettingsPage,
	type SettingsAccess,
} from "../settings-navigation";

type Actor = Pick<PermissionPolicyContext, "instanceRole" | "orgRole">;

function accessFor(runtime: Runtime, actor: Actor): SettingsAccess {
	const features = RUNTIME_FEATURES[runtime];
	const authSource = runtime === "desktop" ? "desktop-session" : "browser-session";
	const granted = new Set<Permission>(
		PERMISSION_KEYS.filter(
			(permission) => evaluatePermission(permission, { ...actor, features, authSource }).allowed,
		),
	);

	return {
		can: (permission) => granted.has(permission),
		hasRuntimeFeature: (feature) => features[feature],
	};
}

function visiblePageIds(access: SettingsAccess) {
	return getVisibleSettingsGroups(access).map((group) => [group.id, group.pages.map((page) => page.id)]);
}

const member = accessFor("server", { instanceRole: "user", orgRole: "member" });
const orgOwner = accessFor("server", { instanceRole: "user", orgRole: "owner" });
const instanceAdmin = accessFor("server", { instanceRole: "admin", orgRole: "owner" });
const desktopOwner = accessFor("desktop", { instanceRole: null, orgRole: "owner" });

describe("settings navigation", () => {
	test("shows a member only their own account pages", () => {
		expect(visiblePageIds(member)).toEqual([
			["account", ["profile", "preferences", "security", "apiKeys", "invitations"]],
		]);
	});

	test("adds the organization pages for organization owners and hides the instance group", () => {
		expect(visiblePageIds(orgOwner)).toEqual([
			["account", ["profile", "preferences", "security", "apiKeys", "invitations"]],
			[
				"organization",
				[
					"organizationGeneral",
					"organizationMembers",
					"organizationSso",
					"organizationMachines",
					"organizationRecovery",
				],
			],
		]);
	});

	test("adds the instance pages for instance administrators", () => {
		const groups = visiblePageIds(instanceAdmin);

		expect(groups.at(-1)).toEqual(["instance", ["instanceUsers", "instanceAuthentication"]]);
	});

	test("limits the desktop app to preferences and recovery", () => {
		expect(visiblePageIds(desktopOwner)).toEqual([
			["account", ["preferences"]],
			["organization", ["organizationRecovery"]],
		]);
	});

	test("refuses pages the actor cannot see", () => {
		expect(isSettingsPageVisible("organizationMembers", member)).toBe(false);
		expect(isSettingsPageVisible("instanceUsers", orgOwner)).toBe(false);
		expect(isSettingsPageVisible("security", desktopOwner)).toBe(false);
	});

	test("opens the first page the actor can see", () => {
		expect(getDefaultSettingsPage(member).id).toBe("profile");
		expect(getDefaultSettingsPage(desktopOwner).id).toBe("preferences");
	});

	test("matches sub-pages to the page they extend", () => {
		expect(findSettingsPageByPath("/settings/organization/machines/connect")?.id).toBe("organizationMachines");
		expect(findSettingsPageByPath("/settings/organization/sso/new")?.id).toBe("organizationSso");
		expect(findSettingsPageByPath("/settings/security")?.id).toBe("security");
		expect(findSettingsPageByPath("/settings")).toBeUndefined();
	});
});

describe("retired settings URLs", () => {
	test.each([
		[{ scope: "organization", hash: "machines" }, "organizationMachines"],
		[{ scope: "organization", hash: "recovery-key" }, "organizationRecovery"],
		[{ scope: "organization" }, "organizationGeneral"],
		[{ tab: "organization" }, "organizationGeneral"],
		[{ scope: "instance" }, "instanceUsers"],
		[{ scope: "personal" }, "profile"],
		[{}, "profile"],
	])("sends %j to %s", (location, expected) => {
		expect(resolveLegacySettingsPage(location, instanceAdmin).id).toBe(expected);
	});

	test("falls back to an account page when the old scope is not available", () => {
		expect(resolveLegacySettingsPage({ scope: "instance" }, orgOwner).id).toBe("profile");
		expect(resolveLegacySettingsPage({ scope: "organization", hash: "machines" }, member).id).toBe("profile");
	});
});
