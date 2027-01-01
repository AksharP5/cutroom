import { useEffect, useRef, useState } from "react";
import type { PointerEvent } from "react";
import type {
  Clip,
  CommandInput,
  Timeline,
} from "../../shared/timeline/schema";
import {
  pictureFadeRoom,
  takesPictureFade,
} from "../../shared/timeline/transition";
import { CLIP_GAP, spanBox } from "./math";
import { transitionLength } from "./TransitionMark";

const EDGES = [
  {
    edge: "in",
    field: "pictureFadeIn",
    transition: "transitionIn",
    label: "Fade in",
  },
  {
    edge: "out",
    field: "pictureFadeOut",
    transition: "transitionOut",
    label: "Fade out",
  },
] as const;
type Edge = (typeof EDGES)[number];

/**
 * A clip's picture fades: a wedge over the frames each one covers, and on a selected clip a handle
 * in each top corner. A drag gives every selected picture that fade as one undo step on release.
 */
export function PictureFades({
  timeline,
  clip,
  selection,
  handles,
  frameAt,
  onEdit,
  onGesture,
}: {
  timeline: Timeline;
  clip: Clip;
  selection: ReadonlySet<string>;
  handles: boolean;
  frameAt(clientX: number): number;
  onEdit(label: string, commands: CommandInput[], basis: Timeline): boolean;
  onGesture(active: boolean): void;
}) {
  const [draft, setDraft] = useState<{ edge: Edge; length: number } | null>(
    null,
  );
  const drag = useRef<{
    edge: Edge;
    from: number;
    length: number;
    basis: Timeline;
    cancel(): void;
  } | null>(null);
  const lengthOf = ({ edge, field }: Edge) =>
    draft?.edge.edge === edge ? draft.length : (clip[field] ?? 0);

  function end(commit: boolean) {
    const held = drag.current;
    if (!held) return;
    drag.current = null;
    held.cancel();
    setDraft(null);
    onGesture(false);
    const { edge, length, basis } = held;
    if (!commit || length === (clip[edge.field] ?? 0)) return;
    const locked = new Set(
      basis.tracks.flatMap((track) => (track.locked ? [track.index] : [])),
    );
    onEdit(
      edge.label,
      basis.clips
        .filter(
          (each) =>
            selection.has(each.id) &&
            takesPictureFade(each) &&
            !each[edge.transition] &&
            !locked.has(each.track),
        )
        .map((each) => ({
          type: "setClip",
          clipId: each.id,
          [edge.field]: Math.min(length, pictureFadeRoom(each, edge.edge)),
        })),
      basis,
    );
  }
  // An edit can take the clip away while its handle is held.
  const latestEnd = useRef(end);
  latestEnd.current = end;
  useEffect(() => () => latestEnd.current(false), []);

  function onPointerDown(event: PointerEvent<HTMLElement>, edge: Edge) {
    if (event.button !== 0) return;
    // The lanes would move the clip underneath.
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    const key = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key !== "Escape") return;
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      end(false);
    };
    document.addEventListener("keydown", key, true);
    drag.current = {
      edge,
      from: frameAt(event.clientX),
      length: clip[edge.field] ?? 0,
      basis: timeline,
      cancel: () => document.removeEventListener("keydown", key, true),
    };
    onGesture(true);
  }

  function onPointerMove(event: PointerEvent<HTMLElement>) {
    const held = drag.current;
    if (!held) return;
    const { edge, from } = held;
    const travel = frameAt(event.clientX) - from;
    held.length = Math.max(
      0,
      Math.min(
        pictureFadeRoom(clip, edge.edge),
        (clip[edge.field] ?? 0) + (edge.edge === "in" ? travel : -travel),
      ),
    );
    setDraft({ edge, length: held.length });
  }

  return (
    <div
      className="tl-mix tl-picture-fades selected"
      style={{ ...spanBox(clip.start, clip.duration, CLIP_GAP), top: 0 }}
    >
      {EDGES.map((edge) => {
        const length = lengthOf(edge);
        const share = `${(length / clip.duration) * 100}%`;
        return (
          <div key={edge.edge} data-edge={edge.edge}>
            {length > 0 && (
              <i className="tl-picture-fade" style={{ width: share }}>
                {draft?.edge === edge && (
                  <span>{transitionLength(length, timeline.fps)}</span>
                )}
              </i>
            )}
            {handles && !clip[edge.transition] && (
              <i
                className="tl-fade-handle"
                data-mix={edge.edge === "in" ? "fadeIn" : "fadeOut"}
                data-picture-fade={edge.edge}
                title={`${edge.label} the picture: ${length} f`}
                style={{ "--fade": share, "--level": 0 }}
                onPointerDown={(event) => onPointerDown(event, edge)}
                onPointerMove={onPointerMove}
                onPointerUp={() => end(true)}
                onPointerCancel={() => end(false)}
                onLostPointerCapture={() => end(false)}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}
