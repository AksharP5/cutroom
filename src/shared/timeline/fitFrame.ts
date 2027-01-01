import type { Clip } from "./schema";

interface Size {
  width: number;
  height: number;
}

/** Where a clip drawn at `size` sits to show whole and centred in the frame, as footage does. */
export function fitFrame(
  size: Size,
  frame: Size,
): Pick<Clip, "x" | "y" | "scaleX" | "scaleY"> {
  const ratio = Math.min(frame.width / size.width, frame.height / size.height);
  // A saved scale keeps four decimals. Rounding up leaves no gap at the frame's edge.
  const scale = Math.ceil(Number((ratio * 1e4).toFixed(4))) / 1e4;
  // Clips turn and scale about their centre.
  const x = (frame.width - size.width) / 2;
  const y = (frame.height - size.height) / 2;
  const scaled = scale === 1 ? null : scale;
  return { x: x || null, y: y || null, scaleX: scaled, scaleY: scaled };
}

/** A composition's clip after its own size or the frame's changes: one that filled the frame still does. */
export function refit(
  clip: Clip,
  before: { size: Size; frame: Size },
  after: { size: Size; frame: Size },
): Clip {
  if (clip.keyframes?.position || clip.keyframes?.scale) return clip;
  const filled = fitFrame(before.size, before.frame);
  return clip.x === filled.x &&
    clip.y === filled.y &&
    clip.scaleX === filled.scaleX &&
    clip.scaleY === filled.scaleY
    ? { ...clip, ...fitFrame(after.size, after.frame) }
    : clip;
}
