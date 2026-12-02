import { TimelinePlaceSchema } from "../../shared/timeline/view";
import type { TimelinePlace } from "../../shared/timeline/view";
import { ApiError, api, json } from "../api";

const places = new Map<string, TimelinePlace>();
const key = (projectId: string, composition: string) =>
  `${projectId}\n${composition}`;

/** Where each timeline of a project was left, as `.cutroom/view.json` holds it. */
export function rememberPlaces(
  projectId: string,
  saved: Readonly<Record<string, TimelinePlace>>,
) {
  for (const [composition, place] of Object.entries(saved))
    places.set(key(projectId, composition), place);
}

export const placeOf = (projectId: string, composition: string) =>
  places.get(key(projectId, composition));

/** Records where a timeline is now, in this tab only. */
export function keepPlace(
  projectId: string,
  composition: string,
  change: Partial<TimelinePlace>,
) {
  const place = {
    frame: 0,
    ppf: 1,
    scroll: 0,
    fitted: true,
    ...placeOf(projectId, composition),
    ...change,
  };
  places.set(key(projectId, composition), place);
  return place;
}

/**
 * Keeps where a timeline is being left, its playhead or its zoom and scroll, and saves it, so
 * coming back to it or reopening the project returns there. `keepalive` lets the save finish
 * while the page unloads.
 */
export function leavePlace(
  projectId: string,
  composition: string,
  change: Partial<TimelinePlace>,
  keepalive = false,
) {
  const place = keepPlace(projectId, composition, change);
  void api(
    `/projects/${encodeURIComponent(projectId)}/timeline-place?composition=${encodeURIComponent(composition)}`,
    TimelinePlaceSchema,
    { ...json("PUT", place), keepalive },
  ).catch((error: unknown) => {
    // A timeline renamed or removed as it is left has nowhere to keep its place.
    if (error instanceof ApiError && error.status === 404) return;
    console.warn("Timeline place", error);
  });
}
