import { LayoutGrid } from "lucide-react";

import { cn } from "@/components/ui/cn";

/** sked fork: the project panel's entry for the read-only "All projects" board, above the project list. */
export function AllProjectsNavigationEntry({
	isActive,
	isCollapsed,
	isMobile,
	onSelect,
}: {
	isActive: boolean;
	isCollapsed: boolean;
	isMobile: boolean;
	onSelect: () => void;
}): React.ReactElement {
	if (isCollapsed) {
		return (
			<button
				type="button"
				title="All projects"
				aria-label="All projects"
				aria-current={isActive ? "page" : undefined}
				onClick={onSelect}
				className={cn(
					"rounded-md shrink-0 border-0 cursor-pointer flex items-center justify-center",
					isMobile ? "w-11 h-11" : "w-8 h-8",
					isActive
						? "bg-accent text-accent-fg"
						: "bg-surface-3 text-text-secondary hover:text-text-primary hover:bg-surface-4",
				)}
			>
				<LayoutGrid size={16} />
			</button>
		);
	}
	return (
		<button
			type="button"
			aria-current={isActive ? "page" : undefined}
			onClick={onSelect}
			className={cn(
				"kb-project-row flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent text-left",
				isActive && "kb-project-row-selected",
			)}
			style={{ padding: "6px 8px" }}
		>
			<LayoutGrid size={14} className={cn("shrink-0", isActive ? "text-accent-fg" : "text-text-secondary")} />
			<span className="min-w-0 flex-1">
				<span className={cn("block text-sm font-medium", isActive ? "text-accent-fg" : "text-text-primary")}>
					All projects
				</span>
				<span className={cn("block text-[10px]", isActive ? "text-accent-fg/60" : "text-text-secondary")}>
					Every project's cards, read-only
				</span>
			</span>
		</button>
	);
}
