import { TimelinePlaceSchema } from "../../shared/timeline/view";
import type { TimelinePlace } from "../../shared/timeline/view";
import { ApiError, api, json } from "../api";

const places = new Map<string, TimelinePlace>();
/** Places still on their way to the server, which can answer with older ones meanwhile. */
const saving = new Map<string, TimelinePlace>();
const key = (projectId: string, composition: string) =>
  `${projectId}\n${composition}`;

/**
 * Reads where each timeline of a project was left, as `.cutroom/view.json` holds it. A place this
 * tab was still saving when the read began is newer than the answer, so it stays.
 */
export async function readPlaces<
  T extends { places: Readonly<Record<string, TimelinePlace>> },
>(projectId: string, read: Promise<T>) {
  const newer = new Set(saving.keys());
  const answer = await read;
  for (const [composition, place] of Object.entries(answer.places)) {
    const at = key(projectId, composition);
    if (!newer.has(at)) places.set(at, place);
  }
  return answer;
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
  const at = key(projectId, composition);
  saving.set(at, place);
  void api(
    `/projects/${encodeURIComponent(projectId)}/timeline-place?composition=${encodeURIComponent(composition)}`,
    TimelinePlaceSchema,
    { ...json("PUT", place), keepalive },
  )
    .catch((error: unknown) => {
      // A timeline renamed or removed as it is left has nowhere to keep its place.
      if (error instanceof ApiError && error.status === 404) return;
      console.warn("Timeline place", error);
    })
    .finally(() => {
      if (saving.get(at) === place) saving.delete(at);
    });
}
