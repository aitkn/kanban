// sked fork: each project's colour, so a card on the "All projects" board shows its project at a
// glance; the sidebar shows the same colour as a dot next to each project, as the legend.

/**
 * Distinct hues on the dark theme, ordered so neighbours in the sidebar differ most. Kept apart from
 * the column colours (blue, purple, red, gold) that link chips and badges use.
 */
export const PROJECT_COLORS = [
	"#2DD4BF", // teal
	"#F472B6", // pink
	"#FBBF24", // amber
	"#A78BFA", // violet
	"#A3E635", // lime
	"#FB923C", // orange
	"#22D3EE", // cyan
	"#E879F9", // fuchsia
	"#34D399", // emerald
	"#FDA4AF", // rose
] as const;

/**
 * Colours in the order the sidebar lists projects (by path), so every project differs while there
 * are no more projects than colours; beyond that they repeat. Adding or removing a project can shift
 * the colours of the projects after it in that order.
 */
export function buildProjectColorById(projects: readonly { id: string; path: string }[]): Map<string, string> {
	const sorted = [...projects].sort((a, b) => a.path.localeCompare(b.path));
	return new Map(
		sorted.map((project, index) => [project.id, PROJECT_COLORS[index % PROJECT_COLORS.length] as string]),
	);
}
