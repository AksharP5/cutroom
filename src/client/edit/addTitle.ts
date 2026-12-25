import { toFrames } from "../../shared/timeline/apply";
import type {
  CommandInput,
  Timeline,
  Track,
} from "../../shared/timeline/schema";
import { TITLE_SECONDS } from "../../shared/timeline/title";
import { higherPlacementTrack } from "../../shared/timeline/tracks";

/** The placeholder a new title opens with, selected so typing replaces it. */
const TITLE_WORDS = "Title";

/**
 * A new title at `at`, drawn over everything that shows in its five seconds except captions and
 * cutouts: on the first unlocked, enabled video track above those and the video destination with
 * that time free, or on a new track when there is none.
 * It never lands on a clip, so adding a title cuts nothing. It has no entrance, so the words being
 * typed are visible at the playhead; the exit keeps its default.
 */
export function addTitleCommands(
  timeline: Timeline,
  destination: Track,
  at: number,
): CommandInput[] {
  const duration = toFrames(TITLE_SECONDS, timeline.fps);
  const { track, prepare } = higherPlacementTrack(
    timeline,
    destination,
    at,
    duration,
    true,
  );
  return [
    ...prepare,
    {
      type: "insert",
      track: track.index,
      at,
      clip: {
        kind: "title",
        text: TITLE_WORDS,
        duration,
        title: { in: { preset: "none" } },
      },
    },
  ];
}
