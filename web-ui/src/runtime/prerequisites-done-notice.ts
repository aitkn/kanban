// sked fork: the toast for a running card whose last prerequisite was just done. The runtime sends the
// notice to every open browser (the card may be on another project), whoever moved the prerequisite.
import { showAppToast } from "@/components/app-toaster";
import type { RuntimeStateStreamPrerequisitesDoneNoticeMessage } from "@/runtime/types";

export function showPrerequisitesDoneNoticeToast(notice: RuntimeStateStreamPrerequisitesDoneNoticeMessage): void {
	const card = `"${notice.title}" (${notice.projectName}#${notice.taskId})`;
	const key = `prerequisites-done-${notice.projectId}-${notice.taskId}`;
	if (notice.delivered) {
		showAppToast(
			{ intent: "success", message: `Told ${card} that all its prerequisites are done.`, timeout: 7000 },
			key,
		);
		return;
	}
	showAppToast(
		{
			intent: "warning",
			icon: "warning-sign",
			message: `All prerequisites of ${card} are done, but its agent could not be told: ${(
				notice.error ?? "its session is not running"
			).replace(/\.$/, "")}. Tell it yourself, or start it again.`,
			timeout: 15000,
		},
		key,
	);
}
