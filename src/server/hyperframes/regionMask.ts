import type { FinishBox } from "./directSchema.ts";
import { fillChroma } from "./vignette.ts";

type Size = { width: number; height: number };

/** The part of the frame, on even pixels, that holds a box of pixels and `margin` more around it. */
function around(
  [left, top, right, bottom]: [number, number, number, number],
  margin: number,
  frame: Size,
) {
  const from = (edge: number) =>
    Math.max(0, 2 * Math.floor((edge - margin) / 2));
  const to = (edge: number, length: number) =>
    Math.min(length, 2 * Math.ceil((edge + margin) / 2));
  const x = Math.min(from(left), frame.width - 2);
  const y = Math.min(from(top), frame.height - 2);
  return {
    x,
    y,
    width: Math.max(2, to(right, frame.width) - x),
    height: Math.max(2, to(bottom, frame.height) - y),
  };
}

/** An edge's softness as the stylesheet's gradient paints it: `half` pixels either side of each edge. */
function ramp(from: number, to: number, half: number) {
  // A later stop never comes before an earlier one.
  const full = from + half;
  const held = Math.max(to - half, full);
  const end = Math.max(to + half, held);
  return (at: number) =>
    at < full
      ? Math.max(0, (at - from + half) / (2 * half))
      : at <= held
        ? 1
        : Math.max(0, (end - at) / (end - held));
}

/**
 * Where a blur or highlight shows: the part of the frame it changes, the part a blur reads to draw
 * it, and an 8-bit 4:2:0 mask over the first.
 */
export function regionMask(region: FinishBox, frame: Size) {
  const left = region.box.x * frame.width;
  const top = region.box.y * frame.height;
  const width = region.box.width * frame.width;
  const height = region.box.height * frame.height;
  const edges: [number, number, number, number] = [
    left,
    top,
    left + width,
    top + height,
  ];
  const half = region.feather / 2;
  const outside = region.effect === "highlight" || region.area === "outside";
  const whole = { x: 0, y: 0, ...frame };
  const area = outside ? whole : around(edges, half, frame);
  const reads = outside ? whole : around(edges, half + 3 * region.blur, frame);
  const across = ramp(edges[0], edges[2], half);
  const down = ramp(edges[1], edges[3], half);
  const radius = Math.min(region.radius, width / 2, height / 2);
  const inside = (x: number, y: number) => {
    if (half) return across(x) * down(y);
    const dx = Math.abs(x - left - width / 2) - width / 2 + radius;
    const dy = Math.abs(y - top - height / 2) - height / 2 + radius;
    const distance =
      Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) +
      Math.min(Math.max(dx, dy), 0) -
      radius;
    return Math.min(1, Math.max(0, 0.5 - distance));
  };
  const mask = Buffer.alloc(area.width * area.height * 1.5);
  for (let row = 0; row < area.height; row++)
    for (let col = 0; col < area.width; col++) {
      const share = inside(area.x + col + 0.5, area.y + row + 0.5);
      mask[row * area.width + col] = Math.round(
        255 * (outside ? 1 - share : share),
      );
    }
  fillChroma(mask, area.width, area.height);
  return { area, reads, mask };
}
