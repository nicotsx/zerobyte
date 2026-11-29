export const machinesLink = { to: "/settings/organization/machines" } as const;

const connectionPath = "/settings/organization/machines/connect";

export const connectionLink = (agentId?: string) => {
	if (!agentId) {
		return { to: connectionPath } as const;
	}

	return { to: connectionPath, search: { agentId } } as const;
};
