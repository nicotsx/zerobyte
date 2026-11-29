import { useMatches } from "@tanstack/react-router";

export function AppHeaderActions() {
	const matches = useMatches();
	const HeaderActions = matches.at(-1)?.staticData?.headerActions;

	if (!HeaderActions) return null;

	return <HeaderActions />;
}
