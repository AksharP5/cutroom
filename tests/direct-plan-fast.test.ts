import { expect, test } from "bun:test";
import { planDirectExport } from "../src/server/hyperframes/directPlan";
import { DirectPlanSchema } from "../src/server/hyperframes/directSchema";
import { trackStackingStyle } from "../src/server/timeline/composition";
import { titleAttributes, titleStyle } from "../src/server/timeline/titles";
import { transitionStyle } from "../src/server/timeline/transitions";
import { defaultTitle } from "../src/shared/timeline/title";

const fps = { num: 30, den: 1 };

function videoTag(
  id: string,
  start: number,
  duration: number,
  track: number,
  style = "",
  attributes = "",
) {
  return `<video id="${id}" src="${id}.mp4" muted data-start="${start}" data-duration="${duration}" data-track-index="${track}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;${style}" ${attributes}></video>`;
}

function pageHtml(body: string, head = "", duration = 4) {
  return `<!doctype html><html><head><style>html,body{margin:0;background:#101010}</style>${head}</head><body><main id="main" data-composition-id="main" data-width="1920" data-height="1080" data-duration="${duration}" class="stage">${body}</main></body></html>`;
}

test("a ranged inset switches underlying shots at the cut and returns to the page colour", () => {
  const html = pageHtml(
    videoTag("inset", 0, 4, 1, "scale:0.5") +
      videoTag("second", 2, 1, 0) +
      videoTag("first", 1, 1, 0),
    trackStackingStyle("main", [0, 1]),
  );
  const { segments } = DirectPlanSchema.parse(
    planDirectExport(html, fps, { start: 15, end: 105 }),
  );
  expect(
    segments.map((run) =>
      run.kind === "source"
        ? [
            run.start,
            run.end,
            run.src,
            run.clipStart,
            run.placement?.beneath,
            run.under?.[0]?.src,
          ]
        : run.reason,
    ),
  ).toEqual([
    [15, 30, "inset.mp4", 0, "#101010", undefined],
    [30, 60, "inset.mp4", 0, null, "first.mp4"],
    [60, 90, "inset.mp4", 0, null, "second.mp4"],
    [90, 105, "inset.mp4", 0, "#101010", undefined],
  ]);
});

test("equal layers paint in document order even when the front clip starts first", () => {
  const clips = videoTag("back", 1, 3, 1) + videoTag("front", 0, 2, 0);
  expect(planDirectExport(pageHtml(clips), fps, null)).toMatchObject({
    segments: [
      { start: 0, end: 30, src: "front.mp4" },
      { start: 30, end: 60, src: "front.mp4", clipStart: 0 },
      { start: 60, end: 120, src: "back.mp4", clipStart: 30 },
    ],
  });
  const head =
    trackStackingStyle("main", [0, 1]) + "<style>#front{z-index:2}</style>";
  expect(
    planDirectExport(pageHtml(clips, head), fps, { start: 30, end: 60 }),
  ).toMatchObject({
    reason: '"back", "front" have authored layer order',
  });
});

test("a range starting inside a dissolve and a dip keeps both on their original timing", () => {
  const html = pageHtml(
    videoTag("base", 0, 4, 0) +
      videoTag(
        "shot",
        1,
        2,
        1,
        "",
        'data-transition-in="dissolve" data-transition-in-duration="1" data-transition-out="dip" data-transition-out-duration="0.5"',
      ) +
      `<div id="warm" data-start="2" data-duration="1" data-track-index="2" data-cutroom-adjustment data-color-grading='{"adjust":{"temperature":0.2}}'></div>`,
    transitionStyle(),
  );
  const { segments } = DirectPlanSchema.parse(
    planDirectExport(html, fps, { start: 45, end: 105 }),
  );
  expect(segments).toMatchObject([
    {
      start: 45,
      end: 60,
      src: "shot.mp4",
      dissolve: { start: 30, frames: 30, edge: "in" },
      under: [{ src: "base.mp4" }],
    },
    {
      start: 60,
      end: 75,
      src: "shot.mp4",
      adjustments: [{ adjust: { temperature: 0.2 } }],
    },
    {
      start: 75,
      end: 83,
      src: "shot.mp4",
      dip: { start: 75, frames: 15, edge: "out" },
      adjustments: [{ adjust: { temperature: 0.2 } }],
    },
    { start: 83, end: 90, src: "base.mp4" },
    { start: 90, end: 105, src: "base.mp4" },
  ]);
  expect(segments[1]).not.toHaveProperty("dissolve");
  expect(segments[3]).toHaveProperty("adjustments");
  expect(segments[4]).not.toHaveProperty("adjustments");
});

test("stylesheet refusals follow document order and distinguish pseudo-elements from harmless rules", () => {
  const clips = videoTag("shot", 0, 4, 0);
  const plan = (css: string) =>
    planDirectExport(pageHtml(clips, `<style>${css}</style>`), fps, null);
  expect(
    plan("video.missing, .stage > #absent, #shot[poster]{opacity:0.5}"),
  ).toMatchObject({
    segments: [{ src: "shot.mp4" }],
  });
  for (const [css, reason] of [
    ["#shot, .stage{opacity:0.5}", "sets opacity on <main>"],
    [
      "main > video[src]:not(.missing){filter:blur(2px)}",
      "sets filter on <video>",
    ],
    [
      "@media (min-width:1px){.stage:has(video){transform:scale(2)}}",
      "sets transform on <main>",
    ],
    [":is(html,video){opacity:0.5}", "sets opacity on <html>"],
    ["#shot, #shot::before{opacity:0.5}", "draws a pseudo-element on <video>"],
    ["video, html::after{background:#fff}", "draws a pseudo-element on <html>"],
  ] as const)
    expect(plan(css)).toEqual({ reason: `a stylesheet ${reason}` });
});

test("a title spanning a thousand shots stays above every one", () => {
  const shots = Array.from({ length: 1000 }, (_, i) =>
    videoTag(`v${i}`, i, 1, 0),
  );
  const title = titleAttributes(defaultTitle(fps), fps)
    .map(([name, value]) => (value === null ? "" : ` ${name}="${value}"`))
    .join("");
  const html = pageHtml(
    `<div id="label" class="clip" data-start="0" data-duration="1000" data-track-index="1"${title}>Name</div>` +
      shots.join(""),
    trackStackingStyle("main", [0, 1]) + titleStyle([]),
    1000,
  );
  const { segments } = DirectPlanSchema.parse(
    planDirectExport(html, fps, null),
  );
  expect(segments).toHaveLength(1000);
  for (const [i, run] of segments.entries())
    expect(run).toMatchObject({ src: `v${i}.mp4`, overlays: ["label"] });
});
