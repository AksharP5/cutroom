import { expect, test } from "bun:test";
import { applyAll, canonicalTimeline } from "../src/shared/timeline/apply";
import type { ClipOrigin } from "../src/shared/timeline/apply";
import {
  CommandSchema,
  emptyTimelineSettings,
} from "../src/shared/timeline/schema";
import type { CommandInput, Timeline } from "../src/shared/timeline/schema";
import {
  parseComposition,
  patchComposition,
  settingsOf,
  timelineContent,
} from "../src/server/timeline/composition";
import { readRegion } from "../src/server/timeline/regions";
import { planFormat } from "../src/server/timeline/format";
import { regionZooms, zoomAt } from "../src/shared/timeline/regionStyle";
import { planPreviewPipeline } from "../src/server/hyperframes/pipelinePlan";
import { planDirectExport } from "../src/server/hyperframes/directPlan";
import {
  liveUpdatePlan,
  previewDocument,
} from "../src/server/hyperframes/previewBridge";
import { sourceRegionCss } from "../src/server/hyperframes/previewTiming";
import { frameLayersAt } from "../src/client/pipeline/layers";
import { countingIds } from "./clip-ids";

const fps = { num: 30, den: 1 };
const mediaLengths = new Map([["talk.mp4", 20]]);
const page = (body: string) =>
  `<!doctype html>\n<html><head></head>\n<body><main id="main" data-composition-id="main" data-width="1920" data-height="1080" data-duration="12" data-fps="30">\n${body}\n</main></body></html>\n`;
const video = (id: string, start: number, duration: number, track = 0) =>
  `<video id="${id}" src="talk.mp4" muted style="position:absolute;inset:0;width:100%;height:100%" data-start="${start}" data-duration="${duration}" data-track-index="${track}"></video>`;

/** Applies commands, writes the HTML, and checks it reads back as the same timeline. */
function edit(html: string, commands: CommandInput[]) {
  const parsed = parseComposition(html, emptyTimelineSettings(), {
    mediaLengths,
  });
  const origins = new Map<string, ClipOrigin>();
  const timeline = canonicalTimeline(
    applyAll(
      parsed.timeline,
      commands.map((command) => CommandSchema.parse(command)),
      { onCreate: (id, origin) => origins.set(id, origin), newId: countingIds },
    ),
  );
  const output = patchComposition(parsed, timeline, origins);
  expect(
    timelineContent(
      parseComposition(output, settingsOf(timeline), { mediaLengths }).timeline,
    ),
  ).toEqual(timelineContent(timeline));
  return { html: output, timeline };
}
const clipOf = (timeline: Timeline, id: string) =>
  timeline.clips.find((clip) => clip.id === id)!;
/** The viewer's zoom scale on each frame from `from` up to `to`. */
function zoomScales(
  { html, timeline }: { html: string; timeline: Timeline },
  from: number,
  to: number,
) {
  const plan = planPreviewPipeline(html, timeline.fps);
  if ("reason" in plan) throw new Error(plan.reason);
  return Array.from({ length: to - from }, (_, index) =>
    (
      frameLayersAt(timeline, plan, from + index, true)?.pictures[0]?.zoom
        ?.scale ?? 1
    ).toFixed(3),
  );
}
/** The zoom scale on every frame of each zoomed picture, in timeline order. */
const timelineZoomScales = (timeline: Timeline) => {
  const size = { width: 1920, height: 1080 };
  return [...regionZooms(timeline, size)]
    .toSorted(([a], [b]) => a.start - b.start)
    .flatMap(([clip, zoom]) =>
      Array.from({ length: clip.duration }, (_, frame) =>
        zoomAt(zoom, frame / 30, fps, size).scale.toFixed(3),
      ),
    );
};
/** The custom properties the region stylesheet gives one clip. */
const zoomOf = (html: string, id: string) =>
  new RegExp(`\\[id="${id}"\\]\\{(--cutroom-zoom:[^}]*)\\}`).exec(html)?.[1];

test("a zoom aimed at a wide button fills the frame with a box of the frame's shape around it", () => {
  const { html, timeline } = edit(page(video("rec", 0, 6)), [
    {
      type: "setClip",
      clipId: "rec",
      region: {
        effect: "zoom",
        box: { x: 0.6, y: 0.1, width: 0.2, height: 0.05 },
        in: 15,
        out: 15,
      },
    },
  ]);
  const region = clipOf(timeline, "rec").region!;
  // 5x around the button's centre, kept inside the frame.
  expect(region.box).toEqual({ x: 0.6, y: 0.025, width: 0.2, height: 0.2 });
  expect(region.ease).toBe("ease-in-out");
  // At full zoom the picture moves toward a 1000 px perspective; projecting the box's corners
  // through it must land them on the frame's corners.
  const full = /translate:(-?[\d.]+)px (-?[\d.]+)px ([\d.]+)px/
    .exec(html.slice(html.indexOf("@keyframes cutroom-zoom")).split("%{")[2]!)!
    .slice(1)
    .map(Number);
  const [tx, ty, tz] = full as [number, number, number];
  const project = (x: number, y: number) => [
    960 + (x + tx - 960) * (1000 / (1000 - tz)),
    540 + (y + ty - 540) * (1000 / (1000 - tz)),
  ];
  const corner = (value: number[]) =>
    value.map((n) => Math.round(n * 1000) / 1000);
  expect(corner(project(0.6 * 1920, 0.025 * 1080))).toEqual([0, 0]);
  expect(corner(project(0.8 * 1920, 0.225 * 1080))).toEqual([1920, 1080]);
  expect(zoomOf(html, "rec")).toContain("--cutroom-zoom-duration:6s");
  expect(html).toContain("perspective:1000px");
});

test("an adjustment layer zooms every picture below it from where each one starts, and none above", () => {
  const { html, timeline } = edit(
    page(
      [video("a", 0, 3), video("b", 3, 3), video("logo", 0, 6, 2)].join("\n"),
    ),
    [
      {
        type: "insert",
        track: 1,
        at: 60,
        clip: {
          kind: "adjustment",
          duration: 60,
          region: {
            effect: "zoom",
            box: { x: 0, y: 0, width: 0.5, height: 0.5 },
          },
        },
      },
    ],
  );
  const layer = clipOf(timeline, "adjustment");
  expect(layer).toMatchObject({
    kind: "element",
    adjustment: true,
    text: null,
  });
  expect(layer.region).toMatchObject({ effect: "zoom", in: 15, out: 15 });
  // The zoom starts 2 s into a and a second before b; the clip on V3 stays put.
  expect(zoomOf(html, "a")).toContain("--cutroom-zoom-delay:2s");
  expect(zoomOf(html, "b")).toContain("--cutroom-zoom-delay:-1s");
  expect(zoomOf(html, "logo")).toBeUndefined();
  expect(html).toContain('data-cutroom-adjustment=""');

  // Moving the layer off the clips takes its zoom away from them.
  const moved = edit(html, [
    { type: "move", clipIds: ["adjustment"], by: 240, mode: "place" },
  ]);
  expect(zoomOf(moved.html, "a")).toBeUndefined();
  expect(moved.html).not.toContain("--cutroom-zoom:");
});

test("a razor keeps the effect running through the cut", () => {
  const { html } = edit(page(video("a", 0, 6)), [
    {
      type: "insert",
      track: 1,
      at: 0,
      clip: {
        kind: "adjustment",
        duration: 120,
        region: { effect: "highlight", in: 10, out: 10 },
      },
    },
  ]);
  const { timeline } = edit(html, [
    { type: "split", clipIds: ["adjustment"], at: 60 },
  ]);
  const [left, right] = timeline.clips
    .filter((clip) => clip.adjustment)
    .toSorted((a, b) => a.start - b.start);
  expect([left!.region!.in, left!.region!.out]).toEqual([10, 0]);
  expect([right!.region!.in, right!.region!.out]).toEqual([0, 10]);
});

test("a razor during a clip zoom preserves the original framing on both sides, even after another cut", () => {
  const original = edit(
    page(video("shot", 0, 2.002)).replace(
      'data-fps="30"',
      'data-fps="30000/1001"',
    ),
    [
      {
        type: "setClip",
        clipId: "shot",
        region: {
          effect: "zoom",
          box: { x: 0.65, y: 0.25, width: 0.2, height: 0.2 },
          in: 15,
          out: 15,
        },
      },
    ],
  );
  const framing = ({ html, timeline }: typeof original) => {
    const plan = planPreviewPipeline(html, timeline.fps);
    if ("reason" in plan) throw new Error(plan.reason);
    return Array.from(
      { length: 60 },
      (_, frame) =>
        frameLayersAt(timeline, plan, frame, true)!.pictures[0]!.zoom!,
    );
  };
  const before = framing(original);
  let cut = original;
  for (const at of [8, 30, 52]) {
    cut = edit(cut.html, [{ type: "split", at }]);
    framing(cut).forEach(({ scale, x, y }, frame) => {
      const expected = before[frame]!;
      expect(scale).toBeCloseTo(expected.scale, 3);
      expect(x).toBeCloseTo(expected.x, 1);
      expect(y).toBeCloseTo(expected.y, 1);
    });
  }
});

test("after a razor in a ramp, trimming, rolling or reshaping one piece keeps both on the zoom's curve", () => {
  const zoomed = (commands: CommandInput[]) =>
    edit(page(video("shot", 0, 2)), [
      { type: "setClip", clipId: "shot", region: { effect: "zoom" } },
      ...commands,
    ]);
  const entrance = zoomed([{ type: "split", at: 8 }]);
  const exit = zoomed([{ type: "split", at: 52 }]);
  const after = (cut: typeof entrance, command: CommandInput) =>
    edit(cut.html, [command]);
  expect(
    zoomScales(
      after(entrance, { type: "trim", clipId: "shot-2", edge: "end", to: 50 }),
      0,
      50,
    ),
  ).toEqual(
    zoomScales(
      zoomed([{ type: "trim", clipId: "shot", edge: "end", to: 50 }]),
      0,
      50,
    ),
  );
  expect(
    zoomScales(
      after(exit, { type: "trim", clipId: "shot", edge: "start", to: 4 }),
      4,
      60,
    ),
  ).toEqual(
    zoomScales(
      zoomed([{ type: "trim", clipId: "shot", edge: "start", to: 4 }]),
      4,
      60,
    ),
  );
  // The entrance runs on through the cut, so trimming its head leaves the piece where it was.
  expect(
    zoomScales(
      after(entrance, { type: "trim", clipId: "shot", edge: "start", to: 4 }),
      4,
      60,
    ),
  ).toEqual(zoomScales(zoomed([]), 4, 60));
  expect(
    zoomScales(
      after(entrance, { type: "roll", from: "shot", to: "shot-2", by: 3 }),
      0,
      60,
    ),
  ).toEqual(zoomScales(zoomed([]), 0, 60));
  expect(
    zoomScales(
      after(entrance, {
        type: "setClip",
        clipId: "shot-2",
        region: { out: 10 },
      }),
      0,
      60,
    ),
  ).toEqual(
    zoomScales(
      zoomed([{ type: "setClip", clipId: "shot", region: { out: 10 } }]),
      0,
      60,
    ),
  );
  // A ramp on the cut edge starts from that piece's own first frame.
  expect(
    zoomScales(
      after(entrance, {
        type: "setClip",
        clipId: "shot-2",
        region: { in: 6 },
      }),
      8,
      9,
    ),
  ).toEqual(["1.000"]);
});

test("a zoom above that cuts a punch-in's entrance short does so on both sides of a razor", () => {
  const uncut = edit(page(video("shot", 0, 6)), [
    { type: "setClip", clipId: "shot", region: { effect: "zoom", in: 30 } },
    {
      type: "insert",
      track: 1,
      at: 20,
      clip: { kind: "adjustment", duration: 40, region: { effect: "zoom" } },
    },
  ]);
  const cut = edit(uncut.html, [{ type: "split", at: 5, clipIds: ["shot"] }]);
  expect(zoomScales(cut, 0, 60)).toEqual(zoomScales(uncut, 0, 60));
});

test("splitting a held zoom does not restart it under or after a later zoom", () => {
  const uncut = edit(page(video("shot", 0, 2)), [
    { type: "setClip", clipId: "shot", region: { effect: "zoom" } },
    {
      type: "insert",
      track: 1,
      at: 5,
      clip: {
        kind: "adjustment",
        duration: 25,
        region: {
          effect: "zoom",
          box: { x: 0, y: 0, width: 0.25, height: 0.25 },
          in: 5,
          out: 0,
        },
      },
    },
  ]);
  const before = zoomScales(uncut, 0, 60);
  for (const at of [20, 35]) {
    const cut = edit(uncut.html, [{ type: "split", at, clipIds: ["shot"] }]);
    expect(zoomScales(cut, 0, 60)).toEqual(before);
  }
});

test("after removing the adjustment, a hold cut still fits the exit to a shortened piece", () => {
  const original = edit(page(video("shot", 0, 2)), [
    { type: "setClip", clipId: "shot", region: { effect: "zoom" } },
  ]);
  const cut = edit(original.html, [
    {
      type: "insert",
      track: 1,
      at: 5,
      clip: { kind: "adjustment", duration: 20, region: { effect: "zoom" } },
    },
    { type: "split", at: 30, clipIds: ["shot"] },
    { type: "remove", clipIds: ["adjustment"] },
  ]);
  const plain = edit(original.html, [{ type: "split", at: 30 }]);
  const roll = (html: string) =>
    edit(html, [{ type: "roll", from: "shot", to: "shot-2", by: 22 }]);
  expect(zoomScales(roll(cut.html), 51, 60)).toEqual(
    zoomScales(roll(plain.html), 51, 60),
  );
  const trim = (html: string) =>
    edit(html, [{ type: "trim", clipId: "shot-2", edge: "end", to: 34 }]);
  const trimmed = trim(cut.html);
  expect(zoomScales(trimmed, 30, 34)).toEqual(
    zoomScales(trim(plain.html), 30, 34),
  );
  const restored = edit(trimmed.html, [
    { type: "trim", clipId: "shot-2", edge: "end", to: 60 },
  ]);
  expect(zoomScales(restored, 0, 60)).toEqual(zoomScales(original, 0, 60));
});

test("converting the project rate keeps both sides of a punch-in on the same curve", () => {
  const shot = edit(page(video("shot", 2.533333, 1.4)), [
    { type: "setClip", clipId: "shot", region: { effect: "zoom" } },
  ]);
  const split = edit(shot.html, [{ type: "split", at: 83 }]);
  const format = { width: 1920, height: 1080, fps: { num: 24, den: 1 } };
  const scales = (html: string) => {
    const settings = emptyTimelineSettings();
    const parsed = parseComposition(html, settings, { mediaLengths });
    const { timeline } = planFormat(parsed, settings, mediaLengths, format);
    return [...regionZooms(timeline, format)].flatMap(([clip, zoom]) =>
      Array.from({ length: clip.duration }, (_, frame) =>
        zoomAt(zoom, frame / 24, format.fps, format).scale.toFixed(4),
      ),
    );
  };
  expect(scales(split.html)).toEqual(scales(shot.html));
});

test("a speed change that shortens a split piece keeps its exit at the new end and its entrance through the cut", () => {
  const zoomed = edit(page(video("shot", 0, 2)), [
    { type: "setClip", clipId: "shot", region: { effect: "zoom" } },
  ]);
  const fast = timelineZoomScales(
    edit(zoomed.html, [
      { type: "split", at: 8 },
      { type: "setTiming", clipId: "shot-2", playbackRate: 3 },
    ]).timeline,
  );
  expect(fast.slice(0, 15)).toEqual(
    timelineZoomScales(zoomed.timeline).slice(0, 15),
  );
  expect(Number(fast.at(-1))).toBeCloseTo(1, 1);
});

test("a speed change on the piece before a cut stretches its part of the zoom to meet the next piece", () => {
  const zoomed = edit(page(video("shot", 0, 2)), [
    { type: "setClip", clipId: "shot", region: { effect: "zoom" } },
  ]);
  const uncut = timelineZoomScales(zoomed.timeline);
  for (const playbackRate of [2, 0.5, 1.5]) {
    const { timeline } = edit(zoomed.html, [
      { type: "split", at: 8 },
      { type: "setTiming", clipId: "shot", playbackRate },
    ]);
    const cut = clipOf(timeline, "shot-2").start;
    const entrance = timelineZoomScales(timeline).slice(0, cut + 1);
    expect(entrance.at(-1)).toBe(uncut[8]);
    expect(entrance).toEqual(entrance.toSorted());
  }
});

test("setting a split piece back to its speed after trying another restores its zoom", () => {
  const zoomed = edit(page(video("shot", 0, 44 / 30)), [
    {
      type: "setClip",
      clipId: "shot",
      region: {
        effect: "zoom",
        box: { x: 0.6, y: 0.15, width: 0.2, height: 0.2 },
        in: 15,
        out: 15,
      },
    },
  ]);
  const uncut = timelineZoomScales(zoomed.timeline);
  for (const [at, playbackRate] of [
    [31, 3],
    [43, 4],
  ] as const) {
    const cut = edit(zoomed.html, [{ type: "split", at }]);
    const tried = edit(cut.html, [
      { type: "setTiming", clipId: "shot", playbackRate },
    ]);
    const back = edit(tried.html, [
      { type: "setTiming", clipId: "shot", playbackRate: 1 },
    ]);
    expect(timelineZoomScales(back.timeline)).toEqual(uncut);
  }
});

test("freezing a sped-up piece in place keeps its part of the zoom", () => {
  const zoomed = edit(page(video("shot", 0, 44 / 30)), [
    {
      type: "setClip",
      clipId: "shot",
      region: {
        effect: "zoom",
        box: { x: 0.6, y: 0.15, width: 0.2, height: 0.2 },
        in: 15,
        out: 15,
      },
    },
    { type: "split", at: 36 },
  ]);
  const fast = edit(zoomed.html, [
    { type: "setTiming", clipId: "shot", playbackRate: 2 },
  ]);
  const frozen = edit(fast.html, [
    { type: "freeze", clipId: "shot", at: 6, mode: "replace" },
  ]);
  expect(timelineZoomScales(frozen.timeline)).toEqual(
    timelineZoomScales(fast.timeline),
  );
});

test("blur and highlight draw over the picture below, so they need an adjustment layer", () => {
  expect(() =>
    edit(page(video("a", 0, 6)), [
      { type: "setClip", clipId: "a", region: { effect: "blur" } },
    ]),
  ).toThrow(/adjustment layer/);
  const { html } = edit(page(video("a", 0, 6)), [
    {
      type: "insert",
      track: 1,
      at: 0,
      clip: {
        kind: "adjustment",
        duration: 60,
        region: {
          effect: "highlight",
          dim: 0.75,
          blur: 4,
          radius: 0,
          feather: 0,
        },
      },
    },
  ]);
  expect(html).toContain("backdrop-filter:blur(4px) brightness(0.25)");
  // Everything outside the box: the frame with the box cut out of it.
  expect(html).toContain(
    'clip-path:path(evenodd,"M0 0H1920V1080H0ZM672 378H1248V702H672Z")',
  );
  expect(html).not.toContain("--cutroom-fade:");
});

test("only validated numbers and names reach the stylesheet", () => {
  expect(
    CommandSchema.safeParse({
      type: "setClip",
      clipId: "a",
      region: {
        effect: "zoom",
        box: { x: 0.9, y: 0, width: 0.5, height: 0.5 },
      },
    }).success,
  ).toBe(false);
  expect(
    CommandSchema.safeParse({
      type: "setClip",
      clipId: "a",
      region: { ease: "x;}body{display:none" },
    }).success,
  ).toBe(false);
  // An attribute edited by hand that does not pass the schema reads as no region.
  expect(
    readRegion(
      JSON.stringify({
        effect: "blur",
        box: { x: "0}</style>", y: 0, width: 0.5, height: 0.5 },
      }),
      fps,
    ),
  ).toBeNull();
  // An id that would close the style element is escaped in its selector.
  const id = "a</style><script>alert(1)</script>";
  const { html } = edit(
    page(video("a&lt;/style&gt;&lt;script&gt;alert(1)&lt;/script&gt;", 0, 6)),
    [{ type: "setClip", clipId: id, region: { effect: "zoom" } }],
  );
  const style = html.slice(
    html.indexOf("<style data-cutroom-region-style"),
    html.indexOf("</style>", html.indexOf("<style data-cutroom-region-style")),
  );
  expect(style).toContain('[id="a\\3c /style>\\3c script>');
  expect(style).not.toContain("<script>");
});

test("the footage pipeline draws a punch-in as a crop of its box scaled to fill the frame", () => {
  const plain = page(video("a", 0, 6));
  const { html, timeline } = edit(plain, [
    {
      type: "setClip",
      clipId: "a",
      region: {
        effect: "zoom",
        box: { x: 0.25, y: 0.125, width: 0.5, height: 0.5 },
        in: 15,
        out: 0,
      },
    },
  ]);
  const plan = planPreviewPipeline(html, fps);
  if ("reason" in plan) throw new Error(plan.reason);
  expect(plan.drawable).toEqual({ a: "fill" });
  const zoom = (frame: number) =>
    frameLayersAt(timeline, plan, frame, true)!.pictures[0]!.zoom!;
  // The export draws the same zoom from the source, frame by frame.
  const exported = planDirectExport(html, fps, { start: 0, end: 180 });
  if ("reason" in exported) throw new Error(exported.reason);
  for (const frame of [0, 10, 60, 120, 179]) {
    const segment = exported.segments.find(
      ({ start, end }) => start <= frame && frame < end,
    );
    const run =
      segment?.kind === "source"
        ? segment.zoom?.find(({ start, end }) => start <= frame && frame < end)
        : undefined;
    const { scale, x, y } = zoom(frame);
    expect(run?.scale).toBeCloseTo(scale, 5);
    expect(run?.x).toBeCloseTo(x, 3);
    expect(run?.y).toBeCloseTo(y, 3);
  }
  // Where a point of the source picture lands in the frame.
  const at = (frame: number, x: number, y: number) => {
    const { scale, x: dx, y: dy } = zoom(frame);
    return [scale * x + dx, scale * y + dy].map(
      (value) => Math.round(value * 1000) / 1000,
    );
  };
  expect(at(0, 0, 0)).toEqual([0, 0]);
  expect(at(0, 1920, 1080)).toEqual([1920, 1080]);
  // Past the ramp, the box's corners are the frame's.
  for (const frame of [15, 100, 179]) {
    expect(at(frame, 480, 135)).toEqual([0, 0]);
    expect(at(frame, 1440, 675)).toEqual([1920, 1080]);
  }
  // Halfway in, the picture is magnified and still covers the frame.
  expect(zoom(7).scale).toBeGreaterThan(1.1);
  expect(zoom(7).scale).toBeLessThan(1.9);
  expect(at(7, 0, 0).every((value) => value <= 0)).toBe(true);
  expect(at(7, 1920, 1080)[0]).toBeGreaterThanOrEqual(1920);
  expect(at(7, 1920, 1080)[1]).toBeGreaterThanOrEqual(1080);

  // A region sheet the timeline would not write could do anything, so it keeps the pipeline off.
  const altered = html.replace(/perspective:1000px/, "perspective:900px");
  expect(altered).not.toBe(html);
  expect(planPreviewPipeline(altered, fps)).toHaveProperty("reason");
});

test("frames under a blur or highlight go to HyperFrames, and the rest stay on the pipeline", () => {
  const { html, timeline } = edit(page(video("a", 0, 6)), [
    {
      type: "insert",
      track: 1,
      at: 60,
      clip: { kind: "adjustment", duration: 30, region: { effect: "blur" } },
    },
  ]);
  const plan = planPreviewPipeline(html, fps);
  if ("reason" in plan) throw new Error(plan.reason);
  expect(frameLayersAt(timeline, plan, 59, true)?.pictures[0]?.clip.id).toBe(
    "a",
  );
  expect(frameLayersAt(timeline, plan, 60, true)).toBeNull();
  expect(frameLayersAt(timeline, plan, 89, true)).toBeNull();
  expect(frameLayersAt(timeline, plan, 90, true)?.pictures[0]?.zoom).toBeNull();
});

test("regions on hidden tracks leave the pipeline and the export on their sources", () => {
  const { html, timeline } = edit(
    page([video("a", 0, 3), video("c", 3, 3), video("b", 3, 2, 1)].join("\n")),
    [
      {
        type: "setClip",
        clipId: "a",
        region: {
          effect: "zoom",
          box: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
        },
      },
      {
        type: "setClip",
        clipId: "b",
        region: {
          effect: "zoom",
          box: { x: 0, y: 0, width: 0.5, height: 0.5 },
        },
      },
      {
        type: "insert",
        track: 2,
        at: 120,
        clip: { kind: "adjustment", duration: 30, region: { effect: "blur" } },
      },
      { type: "setTrack", index: 1, enabled: false },
      { type: "setTrack", index: 2, enabled: false },
    ],
  );
  expect(html).toContain("data-cutroom-track-hidden");
  const plan = planPreviewPipeline(html, fps);
  if ("reason" in plan) throw new Error(plan.reason);
  expect(
    frameLayersAt(timeline, plan, 30, true)?.pictures[0]?.zoom,
  ).not.toBeNull();
  // The hidden blur reads nothing, so its frames stay on the pipeline, with c unzoomed.
  const under = frameLayersAt(timeline, plan, 130, true)!.pictures;
  expect(under.map(({ clip }) => clip.id)).toEqual(["c"]);
  expect(under[0]!.zoom).toBeNull();
  expect(
    planDirectExport(html, fps, { start: 90, end: 180 }),
  ).not.toHaveProperty("reason");
});

test("a hard zoom shows only on its own frames, at NTSC rates too", () => {
  for (const fps of [
    { num: 30000, den: 1001 },
    { num: 24000, den: 1001 },
    { num: 30, den: 1 },
  ]) {
    const rate = `${fps.num}/${fps.den}`;
    const seconds = (frames: number) =>
      Math.round(((frames * fps.den) / fps.num) * 1e6) / 1e6;
    const html = page(video("a", 0, seconds(200)))
      .replace('data-fps="30"', `data-fps="${rate}"`)
      .replace('data-duration="12"', `data-duration="${seconds(200)}"`);
    const { html: zoomed, timeline } = edit(html, [
      {
        type: "insert",
        track: 1,
        at: 120,
        clip: {
          kind: "adjustment",
          duration: 40,
          region: {
            effect: "zoom",
            box: { x: 0.45, y: 0.45, width: 0.1, height: 0.1 },
            in: 0,
            out: 0,
          },
        },
      },
    ]);
    const plan = planPreviewPipeline(zoomed, fps);
    if ("reason" in plan) throw new Error(plan.reason);
    const scale = (frame: number) =>
      Number(
        (
          frameLayersAt(timeline, plan, frame, true)?.pictures[0]?.zoom
            ?.scale ?? 1
        ).toFixed(3),
      );
    const shown = [0, 80, 119, 120, 121, 158, 159, 160, 161].map(scale);
    expect(shown, rate).toEqual([1, 1, 1, 10, 10, 10, 10, 1, 1]);
  }
});

test("a zoom whose ramp would end where the next zoom starts keeps its own ramp up to that frame", () => {
  const zoom = (
    at: number,
    duration: number,
    width: number,
    ramp: { in: number; out: number },
  ): CommandInput => ({
    type: "insert",
    track: width === 0.5 ? 1 : 2,
    at,
    clip: {
      kind: "adjustment",
      duration,
      region: {
        effect: "zoom",
        box: { x: 0.2, y: 0.2, width, height: width },
        ...ramp,
      },
    },
  });
  const scales = (commands: CommandInput[], frames: number[]) => {
    const { html, timeline } = edit(page(video("a", 0, 6)), commands);
    const plan = planPreviewPipeline(html, fps);
    if ("reason" in plan) throw new Error(plan.reason);
    return frames.map((frame) =>
      Number(
        (
          frameLayersAt(timeline, plan, frame, true)?.pictures[0]?.zoom
            ?.scale ?? 1
        ).toFixed(4),
      ),
    );
  };
  const rampIn = zoom(0, 90, 0.5, { in: 20, out: 0 });
  const before = Array.from({ length: 21 }, (_, frame) => frame);
  const alone = scales([rampIn], before);
  expect(alone.slice(19)).toEqual([expect.closeTo(1.99, 2), 2]);
  expect(
    scales([rampIn, zoom(20, 30, 0.25, { in: 0, out: 0 })], before),
  ).toEqual([...alone.slice(0, 20), 4]);
  expect(
    scales([rampIn, zoom(20, 30, 0.25, { in: 10, out: 0 })], before),
  ).toEqual([...alone.slice(0, 20), 1]);

  const rampOut = zoom(0, 60, 0.5, { in: 0, out: 20 });
  const ending = Array.from({ length: 21 }, (_, frame) => 40 + frame);
  const out = scales([rampOut], ending);
  expect(
    scales([rampOut, zoom(60, 30, 0.25, { in: 0, out: 0 })], ending),
  ).toEqual([...out.slice(0, 20), 4]);
});

test("a razor through a punch-in and its undo change only the zoom stylesheet, so the loaded preview updates in place", () => {
  // As the editor leaves a project after its first edits, with its track stylesheet.
  const opened = edit(
    edit(page(`${video("rec", 0, 6)}\n${video("next", 6, 6)}`), [
      { type: "move", clipIds: ["next"], by: 1, mode: "overwrite" },
    ]).html,
    [{ type: "move", clipIds: ["next"], by: -1, mode: "overwrite" }],
  ).html;
  const zoomed = edit(opened, [
    {
      type: "setClip",
      clipId: "rec",
      region: {
        effect: "zoom",
        box: { x: 0.4, y: 0.4, width: 0.2, height: 0.2 },
        in: 15,
        out: 15,
      },
    },
  ]).html;
  // Inside the punch-in's ramp out, so both pieces carry part of the zoom.
  const razored = edit(zoomed, [
    { type: "split", at: 170, clipIds: ["rec"] },
  ]).html;
  const region = sourceRegionCss(zoomed)!;
  // The compiler merges every stylesheet into one, so the zoom rules are found by their text.
  const served = (html: string) =>
    html
      .replace(/<style data-cutroom-region-style="1">\n[\s\S]*?\n<\/style>/, "")
      .replace(
        "<head>",
        `<head><style>main{color:white}\n${sourceRegionCss(html)}\nbody{margin:0}</style>`,
      );
  const timing = (html: string, css: string | null) =>
    previewDocument(html, "index.html", "", undefined, false, [], false, css)
      .timing!;
  for (const read of [(html: string) => html, served]) {
    const before = timing(read(zoomed), region);
    const after = timing(read(razored), sourceRegionCss(razored));
    expect(after.structure).toBe(before.structure);
    expect(after.regionStyle).toBe(sourceRegionCss(razored));
    expect(after.regionStyle).not.toBe(before.regionStyle);
    expect(liveUpdatePlan(before.clips, after.clips)).not.toHaveProperty(
      "refuse",
    );
    expect(liveUpdatePlan(after.clips, before.clips)).not.toHaveProperty(
      "refuse",
    );
  }
  // Without the source's zoom rules, or with other CSS changed, it is structure.
  expect(timing(served(razored), null).structure).not.toBe(
    timing(served(zoomed), null).structure,
  );
  expect(
    timing(served(zoomed).replace("margin:0", "margin:1px"), region).structure,
  ).not.toBe(timing(served(zoomed), region).structure);
});
