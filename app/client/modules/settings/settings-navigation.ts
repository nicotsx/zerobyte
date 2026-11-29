import { redirect } from "@tanstack/react-router";
import {
	ArchiveRestore,
	Building2,
	KeyRound,
	Lock,
	LogIn,
	type LucideIcon,
	MailCheck,
	MonitorCog,
	ShieldCheck,
	SlidersHorizontal,
	User,
	UserCog,
	Users,
} from "lucide-react";
import type { Permission, RuntimeFeature } from "~/lib/permission-policy";

export type SettingsAccess = {
	can: (permission: Permission) => boolean;
	hasRuntimeFeature: (feature: RuntimeFeature) => boolean;
};

export type SettingsGroupId = "account" | "organization" | "instance";

type SettingsPageDefinition = {
	id: string;
	group: SettingsGroupId;
	title: string;
	to: string;
	icon: LucideIcon;
	isVisible: (access: SettingsAccess) => boolean;
};

// The desktop runtime has a single implicit user, so there is no profile or sign-in to manage.
const hasSignIn = (access: SettingsAccess) => access.hasRuntimeFeature("passwordAuthentication");

const settingsPages = [
	{
		id: "profile",
		group: "account",
		title: "Profile",
		to: "/settings/profile",
		icon: User,
		isVisible: hasSignIn,
	},
	{
		id: "preferences",
		group: "account",
		title: "Preferences",
		to: "/settings/preferences",
		icon: SlidersHorizontal,
		isVisible: () => true,
	},
	{
		id: "security",
		group: "account",
		title: "Security",
		to: "/settings/security",
		icon: ShieldCheck,
		isVisible: hasSignIn,
	},
	{
		id: "apiKeys",
		group: "account",
		title: "API keys",
		to: "/settings/api-keys",
		icon: KeyRound,
		isVisible: (access) => access.hasRuntimeFeature("apiKeys"),
	},
	{
		id: "invitations",
		group: "account",
		title: "Invitations",
		to: "/settings/invitations",
		icon: MailCheck,
		isVisible: (access) => access.hasRuntimeFeature("ssoManagement"),
	},
	{
		id: "organizationGeneral",
		group: "organization",
		title: "General",
		to: "/settings/organization/general",
		icon: Building2,
		isVisible: (access) => access.can("organizationSettings.view"),
	},
	{
		id: "organizationMembers",
		group: "organization",
		title: "Members",
		to: "/settings/organization/members",
		icon: Users,
		isVisible: (access) => access.can("organizationMembers.manage"),
	},
	{
		id: "organizationSso",
		group: "organization",
		title: "Single sign-on",
		to: "/settings/organization/sso",
		icon: LogIn,
		isVisible: (access) => access.can("sso.manage"),
	},
	{
		id: "organizationMachines",
		group: "organization",
		title: "Machines",
		to: "/settings/organization/machines",
		icon: MonitorCog,
		isVisible: (access) => access.can("agents.manage") && access.hasRuntimeFeature("remoteAgents"),
	},
	{
		id: "organizationRecovery",
		group: "organization",
		title: "Recovery & export",
		to: "/settings/organization/recovery",
		icon: ArchiveRestore,
		isVisible: (access) => access.can("recoveryKey.download"),
	},
	{
		id: "instanceUsers",
		group: "instance",
		title: "Users",
		to: "/settings/instance/users",
		icon: UserCog,
		isVisible: (access) => access.can("instanceUsers.manage"),
	},
	{
		id: "instanceAuthentication",
		group: "instance",
		title: "Authentication",
		to: "/settings/instance/authentication",
		icon: Lock,
		isVisible: (access) => access.can("registration.manage") || access.can("passwordLogin.manage"),
	},
] as const satisfies readonly SettingsPageDefinition[];

export type SettingsPage = (typeof settingsPages)[number];
type SettingsPageId = SettingsPage["id"];

const settingsGroupTitles: Record<SettingsGroupId, string> = {
	account: "Account",
	organization: "Organization",
	instance: "Instance",
};

type AccessSource = {
	permissions: Record<Permission, boolean>;
	features: Record<RuntimeFeature, boolean>;
};

export function createSettingsAccess(source: AccessSource): SettingsAccess {
	return {
		can: (permission) => source.permissions[permission],
		hasRuntimeFeature: (feature) => source.features[feature],
	};
}

function getSettingsPage(id: SettingsPageId) {
	const page = settingsPages.find((candidate) => candidate.id === id);
	if (!page) {
		throw new Error(`Unknown settings page: ${id}`);
	}

	return page;
}

export function isSettingsPageVisible(id: SettingsPageId, access: SettingsAccess) {
	return getSettingsPage(id).isVisible(access);
}

export function getVisibleSettingsGroups(access: SettingsAccess) {
	const groupIds = Object.keys(settingsGroupTitles) as SettingsGroupId[];
	const groups = groupIds.map((id) => ({
		id,
		title: settingsGroupTitles[id],
		pages: settingsPages.filter((page) => page.group === id && page.isVisible(access)),
	}));

	return groups.filter((group) => group.pages.length > 0);
}

export function getDefaultSettingsPage(access: SettingsAccess, group?: SettingsGroupId): SettingsPage {
	const visiblePages = settingsPages.filter((page) => page.isVisible(access));
	const pageInGroup = visiblePages.find((page) => page.group === group);
	const fallback = visiblePages[0] ?? getSettingsPage("preferences");

	return pageInGroup ?? fallback;
}

/** Sub-pages such as `/settings/organization/machines/connect` belong to the page they extend. */
export function findSettingsPageByPath(pathname: string): SettingsPage | undefined {
	return settingsPages.find((page) => pathname === page.to || pathname.startsWith(`${page.to}/`));
}

type LegacySettingsLocation = {
	scope?: unknown;
	tab?: unknown;
	hash?: string;
};

const legacyHashPages: Record<string, SettingsPageId> = {
	machines: "organizationMachines",
	"recovery-key": "organizationRecovery",
};

/** Maps the retired `/settings?scope=…#anchor` URLs onto the page that now owns that content. */
export function resolveLegacySettingsPage(location: LegacySettingsLocation, access: SettingsAccess): SettingsPage {
	const hashPageId = legacyHashPages[location.hash ?? ""];
	if (hashPageId && isSettingsPageVisible(hashPageId, access)) {
		return getSettingsPage(hashPageId);
	}

	if (location.scope === "organization" || location.tab === "organization") {
		return getDefaultSettingsPage(access, "organization");
	}
	if (location.scope === "instance") {
		return getDefaultSettingsPage(access, "instance");
	}

	return getDefaultSettingsPage(access);
}

export function requireSettingsPage(source: AccessSource, id: SettingsPageId) {
	if (!isSettingsPageVisible(id, createSettingsAccess(source))) {
		throw redirect({ to: "/settings", replace: true });
	}
}
