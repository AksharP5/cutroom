// Modified by Cutroom to skip the pause when the caller has already paused the animation.
import { swallow } from "../diagnostics";

export function holdAnimationAt(
  animation: Animation,
  timeMs: number,
  currentTimeSite: string,
  pauseSite: string,
  alreadyPaused = false,
): void {
  let pauseFailed = false;
  // Pause first so the pending pause holds the seek time, not the next frame's time.
  if (!alreadyPaused) {
    try {
      animation.pause();
    } catch (err) {
      pauseFailed = true;
      swallow(pauseSite, err);
    }
  }
  try {
    animation.currentTime = timeMs;
  } catch (err) {
    swallow(currentTimeSite, err);
  }
  if (pauseFailed) {
    try {
      animation.pause();
    } catch (err) {
      swallow(pauseSite, err);
    }
  }
}
