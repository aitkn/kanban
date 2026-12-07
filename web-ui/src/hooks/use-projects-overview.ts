import { useEffect, useRef, useState } from "react";

import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { RuntimeProjectSummary, RuntimeProjectsOverviewResponse } from "@/runtime/types";
import { useUnmount } from "@/utils/react-use";

/** The least time between two overview reads while project updates keep arriving. */
export const PROJECTS_OVERVIEW_MIN_REFETCH_INTERVAL_MS = 500;

export interface UseProjectsOverviewResult {
	overview: RuntimeProjectsOverviewResponse | null;
	errorMessage: string | null;
}

/**
 * sked fork: the "All projects" board, read while `enabled`. The runtime pushes no overview: every
 * `projects_updated` (a new `projects` array) means some board or session changed, and only a
 * browser showing the overview then reads it, from boards the runtime has already read. Reads are
 * serialized and spaced: updates arriving during a read cause one more read after it, not one each.
 */
export function useProjectsOverview({
	enabled,
	projects,
}: {
	enabled: boolean;
	projects: readonly RuntimeProjectSummary[];
}): UseProjectsOverviewResult {
	const [overview, setOverview] = useState<RuntimeProjectsOverviewResponse | null>(null);
	const [errorMessage, setErrorMessage] = useState<string | null>(null);
	const isReadingRef = useRef(false);
	const isReadQueuedRef = useRef(false);
	const lastReadStartedAtRef = useRef(0);
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const enabledRef = useRef(enabled);
	enabledRef.current = enabled;

	const readRef = useRef<() => void>(() => {});
	readRef.current = () => {
		if (!enabledRef.current) {
			isReadQueuedRef.current = false;
			return;
		}
		if (isReadingRef.current || timerRef.current) {
			isReadQueuedRef.current = true;
			return;
		}
		const waitMs = lastReadStartedAtRef.current + PROJECTS_OVERVIEW_MIN_REFETCH_INTERVAL_MS - Date.now();
		if (waitMs > 0) {
			timerRef.current = setTimeout(() => {
				timerRef.current = null;
				readRef.current();
			}, waitMs);
			return;
		}
		isReadQueuedRef.current = false;
		isReadingRef.current = true;
		lastReadStartedAtRef.current = Date.now();
		void getRuntimeTrpcClient(null)
			.projects.overview.query()
			.then(
				(next) => {
					if (enabledRef.current) {
						setOverview(next);
						setErrorMessage(null);
					}
				},
				(error: unknown) => {
					if (enabledRef.current) {
						setErrorMessage(error instanceof Error ? error.message : String(error));
					}
				},
			)
			.finally(() => {
				isReadingRef.current = false;
				if (isReadQueuedRef.current) {
					readRef.current();
				}
			});
	};

	// `projects` is a new array on every projects_updated, and on entering the view.
	useEffect(() => {
		if (!enabled) {
			return;
		}
		readRef.current();
	}, [enabled, projects]);

	useUnmount(() => {
		if (timerRef.current) {
			clearTimeout(timerRef.current);
		}
	});

	return { overview, errorMessage };
}
