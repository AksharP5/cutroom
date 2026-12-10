/**
 * Counts how playback keeps up, one display frame at a time. A frame is due for each display
 * frame in which the clock asks for a new picture. On the GPU path it is on time when the
 * footage pipeline drew a new picture before the next display frame, even one the playhead
 * has just left: a viewer sees it move. On the HyperFrames path it is on time when the
 * playhead advanced on that display frame: a clock measure, since the page cannot see when
 * HyperFrames paints.
 */
export function createPlaybackCount() {
  /**
   * The display's refresh interval: the shortest gap between display frames so far, and no
   * longer than 60 Hz's, so playback that is slow from its first frame still counts as slow.
   */
  let displayMs = 1000 / 60;
  let last: { now: number; frame: number } | null = null;
  let due = 0;
  let onTime = 0;
  let longestGapMs = 0;
  let seek = false;
  let shownAt: number | null = null;
  /** A GPU picture was due on the last display frame, and the pipeline drew a new one since. */
  let waiting = false;
  let drewNew = false;
  let lastDrawn: number | null = null;

  const shown = (at: number) => {
    if (shownAt !== null) longestGapMs = Math.max(longestGapMs, at - shownAt);
    shownAt = at;
  };

  return {
    /** A display frame of playback at `now`; `framesPerMs` is negative in reverse. */
    tick(now: number, frame: number, framesPerMs: number, gpu: boolean) {
      if (waiting && drewNew) onTime++;
      waiting = false;
      drewNew = false;
      const previous = last;
      last = { now, frame };
      if (!previous) {
        shownAt ??= now;
        return;
      }
      const elapsed = now - previous.now;
      if (elapsed >= 4) displayMs = Math.min(displayMs, elapsed);
      const moved = (frame - previous.frame) * Math.sign(framesPerMs);
      // A loop wrapping, or the playhead put back, is not a picture the clock asked for.
      if (moved < 0) {
        seek = true;
        return;
      }
      const displayFrames = Math.max(1, Math.round(elapsed / displayMs));
      due += Math.min(displayFrames, elapsed * Math.abs(framesPerMs));
      if (!moved) return;
      if (gpu) waiting = true;
      else {
        onTime++;
        shown(now);
      }
    },
    drawn(frame: number, now: number) {
      // A draw that lands while paused, such as in a hidden tab, waits for the next tick.
      if (!last || frame === lastDrawn) return;
      lastDrawn = frame;
      drewNew = true;
      shown(now);
    },
    /** Starts again from the next display frame, as after a hidden tab, whose frames stop. */
    pause() {
      last = null;
      waiting = false;
      shownAt = null;
    },
    /** The counts since the last take. */
    take(now: number) {
      const open = shownAt === null ? 0 : now - shownAt;
      const counts = {
        due: Math.round(due),
        onTime: Math.min(onTime, Math.round(due)),
        longestGapMs: Math.round(Math.max(longestGapMs, open)),
        seek,
      };
      due = 0;
      onTime = 0;
      longestGapMs = 0;
      seek = false;
      return counts;
    },
  };
}
