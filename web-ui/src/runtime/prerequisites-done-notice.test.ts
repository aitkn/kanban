import { beforeEach, describe, expect, it, vi } from "vitest";

import { showPrerequisitesDoneNoticeToast } from "@/runtime/prerequisites-done-notice";

const showAppToastMock = vi.hoisted(() => vi.fn());

vi.mock("@/components/app-toaster", () => ({
	showAppToast: showAppToastMock,
}));

const notice = {
	type: "prerequisites_done_notice" as const,
	projectId: "skedai-web",
	projectName: "web",
	taskId: "a1b2c",
	title: "Use the new schema",
};

describe("showPrerequisitesDoneNoticeToast", () => {
	beforeEach(() => {
		showAppToastMock.mockReset();
	});

	it("names the card that was told", () => {
		showPrerequisitesDoneNoticeToast({ ...notice, delivered: true });
		expect(showAppToastMock).toHaveBeenCalledWith(
			expect.objectContaining({
				intent: "success",
				message: 'Told "Use the new schema" (web#a1b2c) that all its prerequisites are done.',
			}),
			"prerequisites-done-skedai-web-a1b2c",
		);
	});

	it("warns, with the reason, when the card's agent could not be told", () => {
		showPrerequisitesDoneNoticeToast({ ...notice, delivered: false, error: "Task session is not running." });
		expect(showAppToastMock).toHaveBeenCalledWith(
			expect.objectContaining({
				intent: "warning",
				message: expect.stringMatching(
					/^All prerequisites of "Use the new schema" \(web#a1b2c\) are done, but its agent could not be told: Task session is not running\. Tell it yourself/,
				),
			}),
			"prerequisites-done-skedai-web-a1b2c",
		);
	});
});
