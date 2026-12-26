import { expect, test } from "bun:test";
import {
  DEFAULT_HEAD,
  sceneName,
  scenePlacement,
} from "../src/shared/timeline/scene";
import type { Role, Scene } from "../src/shared/timeline/scene";

type Size = { width: number; height: number };
const portrait = { width: 1080, height: 1920 };
const wide = { width: 1920, height: 1080 };

const whole = (pixels: number) => Math.round(pixels) || 0;

/** The part of the frame a scene draws an angle in, and where that puts the head box. */
function drawn(
  scene: Scene,
  role: Role,
  source: Size,
  frame = portrait,
  head = DEFAULT_HEAD,
) {
  const placed = scenePlacement(scene, role, head, source, frame);
  if (!placed.enabled) return null;
  const { top, right, bottom, left } = placed.crop ?? {
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  };
  const scale = placed.scaleX ?? 1;
  const at = (point: number, length: number, offset: number | null = null) =>
    length / 2 + (point - length / 2) * scale + (offset ?? 0);
  const fit = Math.min(
    frame.width / source.width,
    frame.height / source.height,
  );
  const x = (point: number) =>
    at(
      frame.width / 2 + (point - 0.5) * source.width * fit,
      frame.width,
      placed.x,
    );
  const y = (point: number) =>
    at(
      frame.height / 2 + (point - 0.5) * source.height * fit,
      frame.height,
      placed.y,
    );
  return {
    box: [
      Math.max(0, at(left, frame.width, placed.x)),
      Math.max(0, at(top, frame.height, placed.y)),
      Math.min(frame.width, at(frame.width - right, frame.width, placed.x)),
      Math.min(frame.height, at(frame.height - bottom, frame.height, placed.y)),
    ].map(whole),
    head: [
      x(head.x),
      y(head.y),
      x(head.x + head.width),
      y(head.y + head.height),
    ].map(whole),
  };
}

test("in portrait, Side by side rests the whole screen on a camera that fills the bottom half", () => {
  for (const [source, top] of [
    [wide, 352],
    [{ width: 1728, height: 1117 }, 262],
    [{ width: 1440, height: 1080 }, 150],
  ] as const)
    expect(drawn("side", "screen", source)?.box).toEqual([0, top, 1080, 960]);
  // A phone's recording fits the top half by its height.
  expect(drawn("side", "screen", portrait)?.box).toEqual([270, 0, 810, 960]);
  // The camera's full height shows whatever its resolution, so the face never fills the frame.
  for (const source of [wide, { width: 3840, height: 2160 }]) {
    const camera = drawn("side", "camera", source)!;
    expect(camera.box).toEqual([0, 960, 1080, 1920]);
    expect(camera.head).toEqual([250, 1056, 830, 1680]);
  }
  expect(drawn("half", "camera", wide)?.box).toEqual([0, 960, 1080, 1920]);
  expect(drawn("half", "screen", wide)).toBeNull();
});

test("a camera filmed upright shows the part of its height around the head", () => {
  const head = { x: 0.3, y: 0.15, width: 0.4, height: 0.3 };
  const camera = drawn("side", "camera", portrait, portrait, head)!;
  expect(camera.box).toEqual([0, 960, 1080, 1920]);
  expect(camera.head).toEqual([324, 1152, 756, 1728]);
});

test("portrait layouts crop on whole pixels, so an export draws them from their sources", () => {
  const sources = [wide, portrait, { width: 1728, height: 1117 }];
  for (const source of sources)
    for (const [scene, role] of [
      ["camera", "camera"],
      ["screen", "screen"],
      ["side", "camera"],
      ["side", "screen"],
      ["half", "camera"],
    ] as const) {
      const { crop } = scenePlacement(
        scene,
        role,
        DEFAULT_HEAD,
        source,
        portrait,
      );
      // The browser fits the source to whole pixels, and each cropped edge lands on one of both.
      const fit = Math.min(1080 / source.width, 1920 / source.height);
      const fitted = (length: number, frame: number) =>
        frame - 2 * Math.round((frame - length * fit) / 2);
      for (const [edges, length, frame] of [
        [[crop?.left, crop?.right], source.width, 1080],
        [[crop?.top, crop?.bottom], source.height, 1920],
      ] as const) {
        const picture = fitted(length, frame);
        for (const edge of edges) {
          expect((edge ?? 0) % 1).toBe(0);
          const past = (edge ?? 0) - (frame - picture) / 2;
          expect(past < 0 ? 0 : ((past * length) / picture) % 1).toBeCloseTo(
            0,
            6,
          );
        }
      }
    }
});

test("the portrait inset keeps its shape, above where apps draw their buttons", () => {
  expect(drawn("inset", "camera", wide)?.box).toEqual([560, 1020, 1040, 1380]);
});

test("landscape and square frames keep their layouts and names", () => {
  expect(drawn("side", "camera", wide, wide)?.box).toEqual([
    1280, 0, 1920, 1080,
  ]);
  expect(drawn("side", "screen", wide, wide)?.box).toEqual([0, 180, 1280, 900]);
  expect(drawn("inset", "camera", wide, wide)?.box).toEqual([
    1400, 680, 1880, 1040,
  ]);
  expect(drawn("half", "camera", wide, wide)?.box).toEqual([
    960, 0, 1920, 1080,
  ]);
  const square = { width: 1080, height: 1080 };
  expect(drawn("side", "camera", wide, square)?.box).toEqual([
    720, 0, 1080, 1080,
  ]);
  expect(sceneName("side", wide)).toBe("Side by side");
  expect(sceneName("side", square)).toBe("Side by side");
  expect(sceneName("side", portrait)).toBe("Screen above camera");
  expect(sceneName("half", portrait)).toBe("Camera half");
});
