import { useNavigate, useRouteContext } from "@tanstack/react-router";
import { readCookie, writeCookie } from "~/client/hooks/use-cookie-state";

export const BACKUPS_VIEWS = ["cards", "table"] as const;
export type BackupsView = (typeof BACKUPS_VIEWS)[number];

const VIEW_COOKIE = "backups-view";

export const isBackupsView = (value: string): value is BackupsView => BACKUPS_VIEWS.some((view) => view === value);

export const resolveBackupsView = (requestedView: BackupsView | undefined): BackupsView => {
	if (requestedView) return requestedView;

	const storedView = readCookie(VIEW_COOKIE, "cards");
	return isBackupsView(storedView) ? storedView : "cards";
};

export const useBackupsView = () => {
	const navigate = useNavigate();
	const { backupsView } = useRouteContext({ from: "/(dashboard)/backups/" });

	const setView = (next: BackupsView) => {
		writeCookie(VIEW_COOKIE, next);
		void navigate({ to: "/backups", search: { view: next }, replace: true });
	};

	return [backupsView, setView] as const;
};
