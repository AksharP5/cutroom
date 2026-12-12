import { memo } from "react";
import { clipEnd } from "../../shared/timeline/apply";
import { angleOf, SCENE_NAMES } from "../../shared/timeline/scene";
import type { Scene } from "../../shared/timeline/scene";
import type { Timeline } from "../../shared/timeline/schema";
import { spanBox } from "./math";
import type { FrameRange } from "./math";
import { marqueeSelection } from "./selection";
import type { Selection } from "./selection";
import "./scene.css";

export const SCENE_HEIGHT = 20;

type Run = FrameRange & { track: number; scene: Scene };

export function sceneRuns(timeline: Timeline) {
  const pieces = timeline.clips.filter((clip) => clip.scene !== undefined);
  if (!pieces.length) return [];
  const cameras = new Set(
    pieces.flatMap((clip) =>
      clip.link && angleOf(timeline, clip)?.role === "camera"
        ? [clip.link]
        : [],
    ),
  );
  const runs: Run[] = [];
  for (const clip of pieces.sort((a, b) => a.start - b.start)) {
    const { scene, track, start, link } = clip;
    if (
      !scene ||
      (link && cameras.has(link) && angleOf(timeline, clip)?.role !== "camera")
    )
      continue;
    const last = runs.at(-1);
    if (last?.scene === scene && last.track === track && last.to === start)
      last.to = clipEnd(clip);
    else runs.push({ from: start, to: clipEnd(clip), track, scene });
  }
  return runs;
}

export const SceneStrip = memo(function SceneStrip({
  timeline,
  runs,
  linked,
  onSelect,
}: {
  timeline: Timeline;
  runs: Run[];
  linked: boolean;
  onSelect(selection: Selection): void;
}) {
  return (
    <div className="tl-scenes">
      <div className="tl-time">
        {runs.map((run) => (
          <button
            key={`${run.track}:${run.from}`}
            aria-label={SCENE_NAMES[run.scene]}
            style={spanBox(run.from, run.to - run.from)}
            onClick={() =>
              onSelect(
                marqueeSelection(timeline, [run.track], run, undefined, linked),
              )
            }
          >
            <span>{SCENE_NAMES[run.scene]}</span>
          </button>
        ))}
      </div>
    </div>
  );
});
