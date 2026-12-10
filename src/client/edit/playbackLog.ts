import { REASON_LENGTH } from "../../shared/playbackLog";
import type { PlaybackSample } from "../../shared/playbackLog";
import { usePipeline } from "../pipeline/setting";
import { exportActive, useExport } from "./export";
import { createPlaybackCount } from "./playbackCount";
import { useTimeline } from "./timeline";
import { transport, velocity } from "./transport";

const INTERVAL_MS = 5000;

type Interval = Pick<
  PlaybackSample,
  "path" | "reason" | "rate" | "hidden" | "exporting"
> & { start: number };
const opening = (
  start: number,
  path: Interval["path"],
  reason: string | null,
  rate: number,
): Interval => ({ start, path, reason, rate, hidden: false, exporting: false });

let count: ReturnType<typeof createPlaybackCount> | null = null;

/** The footage pipeline drew timeline frame `frame` on the viewer. */
export function pictureDrawn(frame: number) {
  count?.drawn(frame, performance.now());
}

/**
 * While the timeline plays, sends how it keeps up to the local playback log: a sample every
 * 5 seconds of playback and one at stop. Returns the function that stops recording.
 */
export function recordPlayback(project: string) {
  let interval: Interval = opening(0, "html", null, 0);
  let longTasks = 0;
  let longestTaskMs = 0;
  const countTasks = (entries: PerformanceEntryList) => {
    for (const { duration } of entries) {
      longTasks++;
      longestTaskMs = Math.max(longestTaskMs, duration);
    }
  };
  const tasks = new PerformanceObserver((list) =>
    countTasks(list.getEntries()),
  );

  const flush = (now: number) => {
    countTasks(tasks.takeRecords());
    const counts = count!.take(now);
    const sample: PlaybackSample = {
      project,
      path: interval.path,
      reason: interval.reason?.slice(0, REASON_LENGTH) ?? null,
      clips: useTimeline.getState().view?.timeline.clips.length ?? 0,
      rate: interval.rate,
      ms: Math.round(now - interval.start),
      ...counts,
      longTasks,
      longestTaskMs: Math.round(longestTaskMs),
      hidden: interval.hidden,
      exporting: interval.exporting,
    };
    longTasks = 0;
    longestTaskMs = 0;
    if (!sample.due) return;
    fetch("/api/cutroom/playback-log", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(sample),
      keepalive: true,
    })
      .then((response) => {
        if (!response.ok)
          console.warn(
            `The playback log refused a sample (${response.status}).`,
          );
      })
      .catch((error: unknown) =>
        console.warn("Cannot write the playback log:", error),
      );
  };

  transport.observe((now) => {
    const { state, frame, fps } = transport.use.getState();
    const rate = velocity(state);
    const { enabled, active, stopped } = usePipeline.getState();
    const path = active ? "gpu" : "html";
    const reason = active ? null : enabled ? stopped : "GPU playback is off";
    if (!count) {
      count = createPlaybackCount();
      tasks.observe({ type: "longtask" });
      interval = opening(now, path, reason, rate);
    } else if (
      now - interval.start >= INTERVAL_MS ||
      path !== interval.path ||
      reason !== interval.reason ||
      rate !== interval.rate
    ) {
      flush(now);
      interval = opening(now, path, reason, rate);
    }
    if (exportActive(useExport.getState().job)) interval.exporting = true;
    count.tick(now, frame, (rate * fps.num) / fps.den / 1000, path === "gpu");
  });

  const end = () => {
    if (!count) return;
    flush(performance.now());
    count = null;
    tasks.disconnect();
  };
  const stopWatching = transport.use.subscribe(({ state }) => {
    if (!velocity(state)) end();
  });
  // A hidden tab draws nothing and its display frames stop, so the gap is not counted.
  const hide = () => {
    if (!document.hidden || !count) return;
    interval.hidden = true;
    count.pause();
  };
  document.addEventListener("visibilitychange", hide);
  return () => {
    end();
    transport.observe(null);
    stopWatching();
    document.removeEventListener("visibilitychange", hide);
  };
}
