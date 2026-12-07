import { useCallback, useState } from "react";

import { buildAllProjectsViewUrl, parseAllProjectsViewFromSearch } from "@/hooks/app-utils";
import { useWindowEvent } from "@/utils/react-use";

export interface UseAllProjectsViewResult {
	isAllProjectsView: boolean;
	/** Shows the "All projects" board; pushes one history entry so Back returns to the project board. */
	enterAllProjectsView: () => void;
	/**
	 * Back to the current project's board. `push` when the user picked a project, `replace` when a
	 * navigation that already pushed its own entry has to leave the view (a Backlog card opens in
	 * its board's editor).
	 */
	leaveAllProjectsView: (history: "push" | "replace") => void;
}

function writeAllProjectsViewUrl(isAllProjectsView: boolean, history: "push" | "replace"): void {
	const url = new URL(window.location.href);
	const nextUrl = buildAllProjectsViewUrl({
		pathname: url.pathname,
		search: url.search,
		hash: url.hash,
		isAllProjectsView,
	});
	if (history === "push") {
		window.history.pushState({}, "", nextUrl);
		return;
	}
	window.history.replaceState(window.history.state, "", nextUrl);
}

/**
 * sked fork: whether the read-only "All projects" board is shown. The URL (`?view=all`) is the
 * source of truth, so a refresh stays in the view and Back/Forward move in and out of it; the
 * current project stays loaded underneath and a card opened from the view opens on it.
 */
export function useAllProjectsView(): UseAllProjectsViewResult {
	const [isAllProjectsView, setIsAllProjectsView] = useState(() =>
		typeof window === "undefined" ? false : parseAllProjectsViewFromSearch(window.location.search),
	);

	const handlePopState = useCallback(() => {
		setIsAllProjectsView(parseAllProjectsViewFromSearch(window.location.search));
	}, []);
	useWindowEvent("popstate", handlePopState);

	const enterAllProjectsView = useCallback(() => {
		if (parseAllProjectsViewFromSearch(window.location.search)) {
			setIsAllProjectsView(true);
			return;
		}
		writeAllProjectsViewUrl(true, "push");
		setIsAllProjectsView(true);
	}, []);

	const leaveAllProjectsView = useCallback((history: "push" | "replace") => {
		if (parseAllProjectsViewFromSearch(window.location.search)) {
			writeAllProjectsViewUrl(false, history);
		}
		setIsAllProjectsView(false);
	}, []);

	return { isAllProjectsView, enterAllProjectsView, leaveAllProjectsView };
}
