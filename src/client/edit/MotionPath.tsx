import { useLayoutEffect, useRef } from "react";
import { setKeyframe, valueAt } from "../../shared/timeline/keyframes";
import type { Clip } from "../../shared/timeline/schema";
import { isWholePath, positionPath } from "../timeline/keyframeGroup";
import { keyframeKey } from "../timeline/selection";
import { planeOf } from "./pictureDrag";
import { pictureBox, usePictureMove, usePositionWarning } from "./preview";
import { useTimeline } from "./timeline";
import { useTransport } from "./transport";

interface Point {
  x: number;
  y: number;
}

/** A point this near the clip's centre, in screen pixels, leaves presses to the clip. */
const POINT_REACH = 8;

/** Where the clip's centre would be with no Position, in composition pixels, while that is known. */
export function pathOrigin(clipId: string): Point | null {
  const shown = pictureBox.current();
  if (shown?.clipId !== clipId || shown.part || !shown.box?.offset) return null;
  const { box } = shown;
  const centre = planeOf(box);
  return { x: centre.x - box.offset!.x, y: centre.y - box.offset!.y };
}

/**
 * The selected clip's Position keyframes as points on the picture, joined where the clip travels
 * between them. `PictureSelect` takes the presses on the points.
 */
export function MotionPath({
  clip,
  local,
  scale,
  draggable,
}: {
  clip: Clip;
  /** The clip-local frame a move under way will save to. */
  local(): number;
  /** Screen pixels per composition pixel. */
  scale: Point;
  draggable: boolean;
}) {
  const layer = useRef<HTMLDivElement>(null);
  const move = usePictureMove(({ move }) =>
    move?.clipId === clip.id ? move : null,
  );
  const keys = useTimeline(({ selection: { keyframes } }) =>
    keyframes?.clip === clip.id ? keyframes.keys : undefined,
  );
  const stopped = useTransport(({ state }) => state.kind === "stopped");
  const overridden = usePositionWarning(({ warning }) =>
    Boolean(warning?.properties.includes("Position")),
  );
  const from = move && valueAt(clip, "position", local());
  // With the whole path selected, a move takes every point with it.
  const together = move && from && keys && isWholePath(clip, keys);
  const path = overridden
    ? []
    : together
      ? positionPath(clip).map((spot) => ({
          ...spot,
          value: {
            x: spot.value.x + move.x - from.x,
            y: spot.value.y + move.y - from.y,
          },
        }))
      : positionPath(
          move
            ? setKeyframe(clip, "position", local(), { x: move.x, y: move.y })
            : clip,
        );
  useLayoutEffect(() => {
    const draw = () => {
      const element = layer.current;
      if (!element) return;
      const origin = pathOrigin(clip.id);
      element.hidden = !origin;
      if (!origin) return;
      element.style.transform = `translate(${origin.x * scale.x}px, ${origin.y * scale.y}px)`;
      const now = pictureBox.current()!.box!.offset!;
      for (const { frame, value } of path)
        element
          .querySelector(`[data-point="${frame}"]`)
          ?.toggleAttribute(
            "data-here",
            Math.hypot(
              (value.x - now.x) * scale.x,
              (value.y - now.y) * scale.y,
            ) <= POINT_REACH,
          );
    };
    draw();
    return pictureBox.subscribe(draw);
  });
  if (!path.length) return null;

  const at = ({ value }: { value: Point }) =>
    `${value.x * scale.x} ${value.y * scale.y}`;
  // A held keyframe jumps to the next one, so no line joins them.
  const line = path
    .slice(1)
    .flatMap((to, index) =>
      path[index]!.ease === "hold" ? [] : [`M${at(path[index]!)}L${at(to)}`],
    )
    .join("");
  return (
    <div
      ref={layer}
      className="edit-select-path"
      data-draggable={(draggable && stopped) || undefined}
      aria-hidden="true"
      hidden
    >
      <svg>
        <path d={line} />
        <path d={line} />
      </svg>
      {path.map(
        ({ frame, value, ease, keyed }) =>
          keyed && (
            <b
              key={frame}
              data-point={frame}
              data-ease={ease === "hold" ? ease : undefined}
              data-selected={
                keys?.has(keyframeKey("position", frame)) || undefined
              }
              style={{
                transform: `translate(${value.x * scale.x}px, ${value.y * scale.y}px)`,
              }}
            />
          ),
      )}
    </div>
  );
}
