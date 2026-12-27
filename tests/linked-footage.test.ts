import { expect, test } from "bun:test";
import { pictureLayer } from "../src/client/pipeline/compositor";
import { linkedBoxes } from "../src/server/hyperframes/linkedFootage";
import { planPreviewPipeline } from "../src/server/hyperframes/pipelinePlan";
import { planDirectExport } from "../src/server/hyperframes/directPlan";
import { timelinePage } from "../src/server/projects/store";
import { parseComposition } from "../src/server/timeline/composition";
import { emptyTimelineSettings } from "../src/shared/timeline/schema";

const size = { width: 640, height: 360 };
const fps = { num: 24, den: 1 };
const project = {
  id: "take",
  name: "Take",
  path: "",
  createdAt: "",
  updatedAt: "",
};
const style =
  "position:absolute;inset:0;width:100%;height:100%;object-fit:contain";
const page = timelinePage(
  { ...size, fps, name: "Take", duration: 4 },
  `<video id="a" src="a.mp4" muted data-start="0" data-duration="4" data-link="pair" data-track-index="0" data-cutroom-scene="side" style="${style}; clip-path: inset(0px 213.33px 0px 223.34px)"></video>
<video id="b" src="b.mp4" muted data-start="0" data-duration="4" data-link="pair" data-track-index="1" data-cutroom-scene="side" data-hidden style="${style}"></video>`,
);
const sizes = new Map([
  ["a.mp4", size],
  ["b.mp4", size],
]);
const settings = {
  ...emptyTimelineSettings(),
  sources: {
    "a.mp4": { role: "camera" as const, size },
    "b.mp4": { role: "screen" as const, size },
  },
};
const boxesFor = (html: string) =>
  linkedBoxes(project, parseComposition(html, settings), sizes);
const libraries = new Set(["assets/vendor/gsap.min.js"]);

test("the viewer can reserve both angles across a fractional crop without changing export", async () => {
  const boxes = await boxesFor(page);
  expect(boxes).toEqual({ a: 640, b: 640 });
  expect(
    planPreviewPipeline(page, fps, libraries, new Map(), new Map(), boxes),
  ).toMatchObject({
    drawable: { a: "contain", b: "contain" },
    hyperframes: {},
  });
  expect(planDirectExport(page, fps, null, libraries)).toMatchObject({
    reason: expect.stringContaining("pixel"),
  });
  const hidden = page.replace("data-hidden", "data-hidden hidden");
  expect(
    planPreviewPipeline(hidden, fps, libraries, new Map(), new Map(), boxes),
  ).toHaveProperty("reason");
  expect(
    planPreviewPipeline(
      page,
      fps,
      libraries,
      new Map([["b.mp4", "unsupported"]]),
      new Map(),
      boxes,
    ),
  ).toHaveProperty("reason");
});

test("the viewer draws a camera cropped through part of a pixel, which export still refuses", () => {
  const shown = page.replace(" data-hidden", "");
  expect(
    planPreviewPipeline(shown, fps, libraries, new Map(), new Map()),
  ).toMatchObject({
    drawable: { a: "contain", b: "contain" },
    hyperframes: {},
  });
  const alone = shown.replace(/<video id="b"[^>]*><\/video>/, "");
  expect(planDirectExport(alone, fps, null, libraries)).toMatchObject({
    reason: expect.stringContaining("pixel"),
  });
  const turned = shown.replace("clip-path:", "rotate: 2deg; clip-path:");
  expect(
    planPreviewPipeline(turned, fps, libraries, new Map(), new Map()),
  ).not.toMatchObject({ drawable: { a: "contain" } });
});

test("a selector watching a hidden sibling, unknown markup and unprobed media keep native ownership", async () => {
  expect(
    await boxesFor(
      page.replace(
        "</head>",
        "<style>#b[data-hidden] ~ div{filter:blur(2px)}</style></head>",
      ),
    ),
  ).toBeUndefined();
  expect(
    await boxesFor(page.replace("</main>", '<div id="outside"></div></main>')),
  ).toBeUndefined();
  expect(
    await linkedBoxes(
      project,
      parseComposition(page, settings),
      new Map([["a.mp4", size]]),
    ),
  ).toBeUndefined();
});

test("selection follows the saved inset, but handles surround the whole fitted picture", () => {
  const layer = {
    intrinsic: size,
    fit: "contain" as const,
    x: 213.33,
    y: 0,
    scaleX: 1,
    scaleY: 1,
    rotation: 0,
    zoom: null,
    crop: { left: 223.34, right: 213.33, top: 0, bottom: 0 },
  };
  const camera = pictureLayer("camera", layer, 640, 360);
  expect(camera.hit(431, 151)).toBeNull();
  expect(camera.hit(438, 151)).toMatchObject({
    clipId: "camera",
    painted: true,
    box: { x: expect.closeTo(213.33, 6), y: 0, ...size },
  });
  const screen = pictureLayer(
    "screen",
    {
      ...layer,
      x: 0,
      boxWidth: 320,
      crop: { left: 0, right: 0, top: 0, bottom: 0 },
    },
    640,
    360,
  );
  expect(screen.hit(108, 86)).toBeNull();
  expect(screen.hit(108, 154)).toMatchObject({
    clipId: "screen",
    painted: true,
    box: { x: 0, y: 90, width: 320, height: 180 },
  });
  expect(screen.hit(321, 154)).toBeNull();
});
