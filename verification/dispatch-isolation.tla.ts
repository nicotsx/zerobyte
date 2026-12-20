import {
	allowsOrganization,
	allowsRoot,
	allowsRestore,
	allowsRepository,
} from "../app/server/execution/machine-permissions.ts";

type Org = "red" | "blue";
let owner: Org = "red";
let request: Org | "none" = "none";
let connected = true;
let selected = true;
let storage = true;
let sandbox = true;
let enabled = true;
let crossTenant = false;
let unauthorized = false;

export const prepare = (org: Org) => {
	if (request === "none") request = org;
};
export const disconnect = () => {
	connected = false;
};
export const register = (organization: Org, root: boolean, disk: boolean, isolated: boolean) => {
	if (connected) return;
	owner = organization;
	selected = root;
	storage = disk;
	sandbox = isolated;
	connected = true;
};
export const setRemoteAgents = (available: boolean) => {
	enabled = available;
};
export const admit = (restore: boolean) => {
	if (request === "none") return;
	const caps = {
		restore: true,
		restoreSandbox: sandbox ? ("container" as const) : undefined,
		trustedRoots: [
			{ id: "selected", label: "Selected", canBackup: selected, canRestore: selected },
			{ id: "other", label: "Other", canBackup: true, canRestore: true, canStoreRepository: true },
			{ id: "disk", label: "Disk", canBackup: false, canStoreRepository: storage },
		],
	};
	const root = restore ? allowsRestore("remote", caps, "selected") : allowsRoot(caps, "selected", "backup");
	const repo = allowsRepository("remote", caps, { backend: "local", path: "repo", trustedRootId: "disk" });
	if (connected && allowsOrganization(owner, request, enabled) && root && repo) {
		crossTenant = owner !== request;
		unauthorized = !enabled || !selected || !storage || (restore && !sandbox);
	}
	request = "none";
};

export const sameTenant = () => !crossTenant;
export const currentPermissions = () => !unauthorized;
