// sked fork: "Clear Done" on the "All projects" board. The runtime deletes every project's Done
// cards (`projects.clearDone`); the board then refreshes from the projects_updated that follows.
import { useCallback, useState } from "react";

import { showAppToast } from "@/components/app-toaster";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";

function plural(count: number, one: string, many: string): string {
	return `${count} ${count === 1 ? one : many}`;
}

export interface ClearAllProjectsDone {
	isConfirmOpen: boolean;
	isClearing: boolean;
	openConfirm: () => void;
	cancelConfirm: () => void;
	confirmClear: () => void;
}

export function useClearAllProjectsDone(): ClearAllProjectsDone {
	const [isConfirmOpen, setIsConfirmOpen] = useState(false);
	const [isClearing, setIsClearing] = useState(false);

	const openConfirm = useCallback(() => setIsConfirmOpen(true), []);
	const cancelConfirm = useCallback(() => setIsConfirmOpen(false), []);

	const confirmClear = useCallback(() => {
		setIsConfirmOpen(false);
		setIsClearing(true);
		void getRuntimeTrpcClient(null)
			.projects.clearDone.mutate()
			.then(({ clearedTaskCount, clearedProjectCount, failedProjects }) => {
				if (failedProjects.length > 0) {
					showAppToast({
						intent: "danger",
						icon: "warning-sign",
						message: `Could not clear Done on ${failedProjects
							.map((failure) => `${failure.projectId} (${failure.error})`)
							.join(", ")}. Cleared ${plural(clearedTaskCount, "card", "cards")} elsewhere.`,
						timeout: 10000,
					});
					return;
				}
				showAppToast({
					intent: "success",
					message: `Cleared ${plural(clearedTaskCount, "card", "cards")} from Done on ${plural(clearedProjectCount, "project", "projects")}.`,
					timeout: 4000,
				});
			})
			.catch((error: unknown) => {
				showAppToast({
					intent: "danger",
					icon: "warning-sign",
					message: `Could not clear Done: ${error instanceof Error ? error.message : String(error)}`,
					timeout: 7000,
				});
			})
			.finally(() => setIsClearing(false));
	}, []);

	return { isConfirmOpen, isClearing, openConfirm, cancelConfirm, confirmClear };
}
