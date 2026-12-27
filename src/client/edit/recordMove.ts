import { create } from "zustand";
import {
  applyAll,
  frameTime,
  TimelineError,
} from "../../shared/timeline/apply";
import { valueAt } from "../../shared/timeline/keyframes";
import type { PathPoint } from "../../shared/timeline/keyframes";
import { CommandSchema } from "../../shared/timeline/schema";
import type { Clip, CommandInput } from "../../shared/timeline/schema";
import { inspectorSubject } from "./inspector/fields";
import type { Placed } from "./pictureDrag";
import { showKeyRefusal, useTimeline } from "./timeline";
import { transport, useTransport } from "./transport";

/** The clip whose next drag on the picture records a move, and whether that drag is under way. */
export const useRecordMove = create<{
  clipId: string | null;
  recording: boolean;
}>(() => ({ clipId: null, recording: false }));

export const disarmRecordMove = () =>
  useRecordMove.setState({ clipId: null, recording: false });

export const recordMoveCommand = (
  clip: Clip,
  points: PathPoint[],
  tolerance?: number,
): CommandInput => ({
  type: "recordMove",
  clipId: clip.id,
  points,
  tolerance,
});

/** Readies the selected clip for a take, or says why it can't have one. Asked again, it stops. */
export function armRecordMove(projectId: string) {
  if (useRecordMove.getState().clipId) return disarmRecordMove();
  const { view, selection } = useTimeline.getState();
  const clip = view && inspectorSubject(view.timeline, selection)?.clip;
  if (!clip) {
    showKeyRefusal(
      projectId,
      view?.composition,
      "Select a clip to record its move.",
    );
    return;
  }
  const refuse = (message: string) =>
    showKeyRefusal(projectId, view.composition, message, {
      timeline: view.timeline,
      target: { clipIds: [clip.id] },
    });
  const frame = useTransport.getState().frame - clip.start;
  if (frame < 0 || frame >= clip.duration - 1) {
    refuse("Move the playhead over the clip to record its move.");
    return;
  }
  const at = valueAt(clip, "position", frame);
  try {
    applyAll(view.timeline, [
      CommandSchema.parse(
        recordMoveCommand(clip, [
          { frame, ...at },
          { frame: frame + 1, ...at },
        ]),
      ),
    ]);
  } catch (error) {
    if (!(error instanceof TimelineError)) throw error;
    refuse(error.message);
    return;
  }
  transport.seek(clip.start + frame);
  useRecordMove.setState({ clipId: clip.id, recording: false });
}

const SETTLE_FRAMES = 10;
/** Screen pixels a saved move may stray from the drag: less than a hand's own shake. */
export const TAKE_REACH = 2;

/** One recorded drag. */
export interface Take {
  /** The playhead when it began. */
  start: number;
  /** The timeline frames that played, each with the page time it was due. */
  frames: Map<number, number>;
  placed: Placed[];
  stop: () => void;
}

/**
 * Plays from the playhead and notes when each frame was due. `finish` is called when playback
 * stops or reaches the clip's end, whatever the loop or the marks say.
 */
export function startTake(clip: Clip, finish: () => void): Take {
  const { frame: start, span, fps } = useTransport.getState();
  const last = clip.start + clip.duration - 1;
  const frames: Take["frames"] = new Map();
  transport.seek(start);
  transport.loopSpan({ first: start, end: last + 1 });
  const unsubscribe = useTransport.subscribe(({ state, frame }, before) => {
    if (state.kind !== "playing") {
      if (frames.size) finish();
      return;
    }
    if (frame < before.frame) return finish();
    if (frames.has(frame)) return;
    const clock = transport.clock();
    const due = clock
      ? clock.at -
        performance.timeOrigin +
        (frameTime(frame, fps) - clock.time) * 1000
      : performance.now();
    // Playback takes a moment to get going, so the first frames take their times from a later one.
    if (frames.size <= SETTLE_FRAMES)
      for (const earlier of frames.keys())
        frames.set(earlier, due - frameTime(frame - earlier, fps) * 1000);
    frames.set(frame, due);
    if (frame >= last) finish();
  });
  transport.dispatch({ type: "toggle" });
  useRecordMove.setState({ recording: true });
  return {
    start,
    frames,
    placed: [],
    stop() {
      unsubscribe();
      transport.loopSpan(span);
      useRecordMove.setState({ recording: false });
    },
  };
}
