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

type Piece = { track: number; scene: Scene };
type Run = FrameRange & Piece;

export function sceneRuns(timeline: Timeline) {
  if (!timeline.clips.some((clip) => clip.scene)) return [];
  const cameras = new Set<Piece>();
  const screens = new Set<Piece>();
  const edges = timeline.clips.flatMap((clip) => {
    if (!clip.scene) return [];
    const active =
      angleOf(timeline, clip)?.role === "camera" ? cameras : screens;
    const piece = { track: clip.track, scene: clip.scene };
    return [
      { frame: clip.start, active, piece, start: true },
      { frame: clipEnd(clip), active, piece, start: false },
    ];
  });
  const runs: Run[] = [];
  edges.sort((a, b) => a.frame - b.frame);
  for (const [i, { frame: from, active, piece, start }] of edges.entries()) {
    if (start) active.add(piece);
    else active.delete(piece);
    const to = edges[i + 1]?.frame;
    if (to === undefined || from === to) continue;
    const lead = cameras.values().next().value ?? screens.values().next().value;
    if (!lead) continue;
    const last = runs.at(-1);
    if (
      last?.scene === lead.scene &&
      last.track === lead.track &&
      last.to === from
    )
      last.to = to;
    else runs.push({ from, to, ...lead });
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
