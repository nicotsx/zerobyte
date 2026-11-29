export const machinesLink = { to: "/settings", search: { scope: "organization" }, hash: "machines" } as const;

export const connectionLink = (agentId?: string) => {
	const search = agentId ? { agentId, scope: "organization" as const } : { scope: "organization" as const };

	return { to: "/settings/machines/connect", search } as const;
};
