// sked fork: project colours on the "All projects" board.
import { describe, expect, it } from "vitest";

import { buildProjectColorById, PROJECT_COLORS } from "@/utils/project-colors";

describe("buildProjectColorById (sked fork)", () => {
	it("gives each project its own colour, in the sidebar's order by path", () => {
		const colors = buildProjectColorById([
			{ id: "web", path: "/repos/skedai-web" },
			{ id: "db", path: "/repos/skedai-db" },
			{ id: "ai", path: "/repos/sked-ai" },
		]);

		expect([colors.get("ai"), colors.get("db"), colors.get("web")]).toEqual(PROJECT_COLORS.slice(0, 3));
	});

	it("keeps every colour distinct up to the palette's size, then repeats", () => {
		const projects = Array.from({ length: PROJECT_COLORS.length + 1 }, (_, index) => ({
			id: `p${index}`,
			path: `/repos/p${String(index).padStart(2, "0")}`,
		}));
		const colors = buildProjectColorById(projects);

		expect(new Set(projects.slice(0, PROJECT_COLORS.length).map((project) => colors.get(project.id))).size).toBe(
			PROJECT_COLORS.length,
		);
		expect(colors.get(`p${PROJECT_COLORS.length}`)).toBe(PROJECT_COLORS[0]);
	});
});
