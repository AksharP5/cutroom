import { memo, useSyncExternalStore } from "react";
import { formatTimecode } from "../../shared/timeline/timecode";
import { angleOf, sceneName, sceneSpans } from "../../shared/timeline/scene";
import type { Scene } from "../../shared/timeline/scene";
import type { Timeline, TimelineView } from "../../shared/timeline/schema";
import { spanBox } from "./math";
import type { FrameRange } from "./math";
import { marqueeSelection } from "./selection";
import type { Selection } from "./selection";
import type { TimelineClock } from "./Timeline";
import "./scene.css";

export const SCENE_HEIGHT = 20;

type Piece = { track: number; scene: Scene; portraitLayout?: true };
type Run = FrameRange & Piece;

export function sceneRuns(timeline: Timeline) {
  const cameras = new Set<Piece>();
  const screens = new Set<Piece>();
  const edges = timeline.clips.flatMap((clip) => {
    const role = angleOf(timeline, clip)?.role;
    if (!role) return [];
    const active = role === "camera" ? cameras : screens;
    return sceneSpans(clip).flatMap(({ from, to, scene }) => {
      const piece = {
        track: clip.track,
        scene,
        ...(clip.portraitLayout && { portraitLayout: clip.portraitLayout }),
      };
      return [
        { frame: from, active, piece, start: true },
        { frame: to, active, piece, start: false },
      ];
    });
  });
  const runs: Run[] = [];
  // At a shared frame one piece ends before the next starts.
  edges.sort((a, b) => a.frame - b.frame || +a.start - +b.start);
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
      last.portraitLayout === lead.portraitLayout &&
      last.track === lead.track &&
      last.to === from
    )
      last.to = to;
    else runs.push({ from, to, ...lead });
  }
  return runs;
}

/**
 * The scene of each stretch of the take. A click selects that stretch, which the scene keys and
 * the inspector's Scene then set, with the clips under it.
 */
export const SceneStrip = memo(function SceneStrip({
  timeline,
  frame,
  runs,
  linked,
  clock,
  selected,
  onSelect,
}: {
  timeline: Timeline;
  frame: TimelineView["size"];
  runs: Run[];
  linked: boolean;
  clock: TimelineClock;
  selected: FrameRange | undefined;
  onSelect(selection: Selection): void;
}) {
  const current = useSyncExternalStore(clock.subscribe, () => {
    const frame = clock.frame();
    return runs.findIndex((run) => run.from <= frame && frame < run.to);
  });
  return (
    <div className="tl-scenes">
      <div className="tl-time">
        {runs.map((run, index) => (
          <button
            key={`${run.track}:${run.from}`}
            aria-label={`${sceneName(run.scene, run.portraitLayout ? frame : undefined)}, ${formatTimecode(run.from, timeline.fps)} to ${formatTimecode(run.to, timeline.fps)}`}
            aria-pressed={
              !!selected && selected.from <= run.from && run.to <= selected.to
            }
            data-current={index === current || undefined}
            style={spanBox(run.from, run.to - run.from)}
            onClick={() => {
              const picked = marqueeSelection(
                timeline,
                [run.track],
                run,
                undefined,
                linked,
              );
              onSelect({
                ...picked,
                scene: {
                  from: run.from,
                  to: run.to,
                  clips: timeline.clips.filter(({ id }) => picked.ids.has(id)),
                },
              });
            }}
          >
            <span>
              {sceneName(run.scene, run.portraitLayout ? frame : undefined)}
            </span>
          </button>
        ))}
        {selected && (
          <i
            className="tl-scene-selected"
            style={spanBox(selected.from, selected.to - selected.from)}
            aria-hidden
          />
        )}
      </div>
    </div>
  );
});
