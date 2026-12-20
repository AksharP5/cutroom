import { expect, test } from "bun:test";
import { parse } from "parse5";
import { ensureHfIds } from "@hyperframes/parsers/hf-ids";
import type { DefaultTreeAdapterTypes } from "parse5";
import {
  parseComposition,
  trackStackingStyle,
} from "../src/server/timeline/composition";
import {
  TRANSITION_CSS,
  transitionStyle,
} from "../src/server/timeline/transitions";
import { keyframeStyle } from "../src/server/timeline/keyframes";
import { emptyTimelineSettings } from "../src/shared/timeline/schema";
import {
  previewDocument,
  previewScene,
  withPreviewBridge,
  withPreviewClipIdentities,
} from "../src/server/hyperframes/previewBridge";

function videoAttributes(source: string) {
  const visit = (
    nodes: DefaultTreeAdapterTypes.ChildNode[],
  ): Map<string, string>[] =>
    nodes.flatMap((node) => {
      if (!("tagName" in node)) return [];
      if (node.tagName === "video")
        return [new Map(node.attrs.map(({ name, value }) => [name, value]))];
      return visit(node.childNodes);
    });
  return visit(parse(withPreviewBridge(source)).childNodes);
}

test("a scene file the runtime fetches keeps the page's media treatment without a bridge of its own", () => {
  const scene =
    previewScene(`<template><main data-composition-id="bed" data-fps="30">
    <audio id="bed" src="bed.wav" data-start="0" data-duration="2"></audio>
    <video id="split" data-start="3.366667" data-duration="0.033333" src="picture.mp4"></video>
    </main></template>`);
  expect(scene).toContain(
    '<audio crossorigin="anonymous" preload="none" id="bed"',
  );
  expect(scene).toContain(`data-start="${101 / 30}"`);
  expect(scene).not.toContain("<script");
  expect(scene).not.toContain("data-hf-cutroom-clip-id");
});

test("the preview skips picture animations on hidden audio before any merged author rules", () => {
  const audio =
    ":where(audio:not([controls])):is([data-transition-in],[data-transition-out]){animation-name:none}";
  const authored = ".title{color:white}";
  const merged = trackStackingStyle("main", [0]).replace(
    "</style>",
    `\r\n\r\n${TRANSITION_CSS}\r\n\r\n${authored}</style>`,
  );
  const page = `<html><head>${merged}</head><body></body></html>`;
  expect(previewDocument(page, "index.html", "").html).toContain(
    merged.replace(TRANSITION_CSS, `${TRANSITION_CSS}\n${audio}`),
  );
  expect(
    previewDocument(
      transitionStyle().replaceAll("\n", "\r\n"),
      "index.html",
      "",
    ).html,
  ).toContain(`\n${audio}\r\n</style>`);
  expect(withPreviewBridge(page)).toContain(merged);
});

test("hidden audio keeps its animations wherever authored CSS could start one later", () => {
  const audio = '<audio src="a.wav" data-transition-out="dissolve"></audio>';
  const page = (head: string, body = "") =>
    `<html><head>${transitionStyle()}${head}</head><body>${body}${audio}</body></html>`;
  const served = (source: string) =>
    previewDocument(source, "index.html", "").html.includes(
      ":where(audio:not([controls]))",
    );
  expect(served(page("<style>#badge{color:red}</style>"))).toBe(true);
  for (const source of [
    page("<style>#badge::before{animation:slide 4s}</style>"),
    page("<style>.late ~ #badge{transition:transform 1s}</style>"),
    page("<style>@import url(motion.css);</style>"),
    page('<link rel="stylesheet" href="motion.css">'),
    page("", '<div style="animation:slide 4s"></div>'),
    page("", '<div data-composition-src="scene.html"></div>'),
    page("", "<svg><style>rect{animation:slide 4s}</style></svg>"),
  ])
    expect(served(source)).toBe(false);
});

test("a scene page's own keyframe sheet still lets hidden audio skip its animations", () => {
  const motion = "position 0 0 0, 1 120 0";
  const keyframes = (value: string) =>
    keyframeStyle([value], { num: 30, den: 1 })!
      .split("\n")
      .slice(1, -1)
      .join("\n");
  // The compiled page merges Cutroom's sheets and the page's own styles into one.
  const page = (sheet: string, authored: string) =>
    `<html><head>${trackStackingStyle("main", [0]).replace("</style>", `\n\n${TRANSITION_CSS}\n\n${sheet}\n\n${authored}</style>`)}</head><body><main data-composition-id="main" data-fps="30"><video src="v.mp4" muted data-start="0" data-duration="2" data-cutroom-keyframes="${motion}"></video><audio src="a.wav" data-start="0" data-duration="2" data-transition-out="dissolve"></audio></main></body></html>`;
  const served = (source: string) =>
    previewDocument(source, "index.html", "").html.includes(
      ":where(audio:not([controls]))",
    );
  expect(served(page(keyframes(motion), "main{color:white}"))).toBe(true);
  expect(
    served(page(keyframes(motion), "#badge::before{animation:slide 4s}")),
  ).toBe(false);
  expect(
    served(page(keyframes("position 0 0 0, 1 60 0"), "main{color:white}")),
  ).toBe(false);
});

test("copies of the transition rules in authored text and unrelated styles stay intact", () => {
  const saved = transitionStyle();
  const source = `<head><style>${TRANSITION_CSS}</style>
    <style data-cutroom-track-stacking="main">/*\n${TRANSITION_CSS}\n*/</style>
    <script>const example = \`${saved}\`;</script></head>
    <body><template>${saved}</template><svg>${saved}</svg></body>`;
  expect(previewDocument(source, "index.html", "").html).not.toContain(
    ":where(audio:not([controls]))",
  );
});

test("served split boundaries use exact frames, keeping source offsets and authored fractional timing", () => {
  const [split, fractional] =
    videoAttributes(`<main data-composition-id="main" data-fps="30">
    <video data-start="3.366667" data-duration="0.033333" data-media-start="1.234567" src="picture.mp4"></video>
    <video data-start="3.3711" data-duration="0.024" src="picture.mp4"></video>
    </main>`);
  expect(Number(split!.get("data-start"))).toBe(101 / 30);
  expect(
    Number(split!.get("data-start")) + Number(split!.get("data-duration")),
  ).toBe(102 / 30);
  expect(split!.get("data-media-start")).toBe("1.234567");
  expect(split!.get("crossorigin")).toBe("anonymous");
  expect(fractional!.get("data-start")).toBe("3.3711");
  expect(fractional!.get("data-duration")).toBe("0.024");
});

test("preview boundaries follow the composition's rational frame rate and explicit ends", () => {
  const [video] =
    videoAttributes(`<main data-composition-id="main" data-fps="30000/1001">
    <div><video data-start="2.535867" data-end="2.569233" src="picture.mp4"></video></div>
    </main>`);
  expect(Number(video!.get("data-start"))).toBe((76 * 1001) / 30000);
  expect(Number(video!.get("data-end"))).toBe((77 * 1001) / 30000);
});

test("preview clip markers match the timeline for named, anonymous and colliding identities", () => {
  const html = `<main data-composition-id="main" data-duration="4">
    <div data-hf-id="front" data-start="0" data-duration="4">Front</div>
    <div data-start="0" data-duration="0">Never shown</div>
    <div data-start="0" data-duration="4">Generated</div>
    <div id="clip-1" data-start="0" data-duration="4">Reserved</div>
    <div data-hf-id="front" data-start="0" data-duration="4"><span data-start="0" data-duration="4">Nested</span></div>
  </main>`;
  const timeline = parseComposition(html, emptyTimelineSettings()).timeline;
  const markers: string[] = [];
  const visit = (nodes: DefaultTreeAdapterTypes.ChildNode[]) => {
    for (const node of nodes) {
      if (!("tagName" in node)) continue;
      const marker = node.attrs.find(
        ({ name }) => name === "data-hf-cutroom-clip-id",
      );
      if (marker) markers.push(marker.value);
      visit(node.childNodes);
    }
  };
  visit(parse(withPreviewBridge(html)).childNodes);
  expect(markers).toEqual(["front", "clip-2", "clip-1", "clip-3"]);
  expect(markers.toSorted()).toEqual(
    timeline.clips.map((clip) => clip.id).toSorted(),
  );
  const compiled = withPreviewClipIdentities(ensureHfIds(html), html);
  markers.length = 0;
  visit(parse(withPreviewBridge(compiled)).childNodes);
  expect(markers).toEqual(["front", "clip-2", "clip-1", "clip-3"]);
});

test("standalone template previews keep the scoped timeline's generated identities", () => {
  const source = `<template><main data-composition-id="scene" data-duration="4"><div data-start="0" data-duration="4">Words</div></main></template>`;
  const compiled = ensureHfIds(
    `<html><body><main data-composition-id="scene" data-duration="4"><div data-start="0" data-duration="4">Words</div></main></body></html>`,
  );
  const marked = withPreviewClipIdentities(compiled, source, "sub-composition");
  expect(marked).toContain('data-hf-cutroom-clip-id="clip-1"');
  expect(
    parseComposition(source, emptyTimelineSettings(), {
      scope: "sub-composition",
    }).timeline.clips[0]!.id,
  ).toBe("clip-1");
});

test("measured media windows filter the same clips before assigning generated names", () => {
  const source = `<html><body><main data-composition-id="main" data-duration="4"><audio data-start="0.01" src="click.wav"></audio><div data-start="0" data-duration="4">Words</div></main></body></html>`;
  const lengths = new Map([["click.wav", 0.001]]);
  const marked = withPreviewClipIdentities(
    ensureHfIds(source),
    source,
    "document",
    lengths,
  );
  expect(
    parseComposition(source, emptyTimelineSettings(), {
      mediaLengths: lengths,
    }).timeline.clips.map((clip) => clip.id),
  ).toEqual(["clip-1"]);
  expect(marked).toContain('data-hf-cutroom-clip-id="clip-1"');
  expect(marked).not.toContain('data-hf-cutroom-clip-id="clip-2"');
  expect(marked.match(/data-hf-cutroom-clip-id=/g)).toHaveLength(1);
});

test("script provenance leaves inert project data unchanged", () => {
  const data = '{"title":"Launch","frames":[0,15,30]}';
  const html = `<html><head><script id="settings" type="application/json">${data}</script></head><body><main data-composition-id="main" data-duration="2"></main><script>setTimeout(() => {}, 16);</script></body></html>`;
  const served = withPreviewBridge(html);
  const settings = served.match(
    /<script id="settings" type="application\/json">([^<]+)<\/script>/,
  )?.[1];
  expect(settings).toBe(data);
  expect(JSON.parse(settings!)).toEqual({
    title: "Launch",
    frames: [0, 15, 30],
  });
});
