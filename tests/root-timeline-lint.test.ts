import { expect, test } from "bun:test";
import { fontFaceRule, withFontRules } from "../src/server/fonts/project";
import { lintRootTimeline } from "../src/server/hyperframes/rootTimelineLint";
import { timelinePage } from "../src/server/projects/store";
import {
  declareTrackLayer,
  parseComposition,
  patchComposition,
} from "../src/server/timeline/composition";
import { applyAll, canonicalTimeline } from "../src/shared/timeline/apply";
import type { ClipOrigin } from "../src/shared/timeline/apply";
import {
  CommandSchema,
  emptyTimelineSettings,
} from "../src/shared/timeline/schema";
import type { CommandInput } from "../src/shared/timeline/schema";
import { countingIds } from "./clip-ids";

const fresh = timelinePage({
  name: "Root lint",
  width: 1920,
  height: 1080,
  fps: { num: 30, den: 1 },
  duration: 12,
});

test("starter CSS, managed fonts and timeline edit output are valid on a root timeline", () => {
  expect(lintRootTimeline(fresh, "index.html")).toEqual([]);
  const fontRule = fontFaceRule(
    {
      family: "Example",
      weight: 400,
      style: "normal",
      format: "woff2",
      extension: "woff2",
    },
    "assets/fonts/Example-400.woff2",
  );
  const withMedia = withFontRules(
    fresh.replace(
      "</main>",
      `
<video id="a" src="talk.mp4" muted data-start="0" data-duration="3" data-media-start="1" data-track-index="0"></video>
<video id="b" src="talk.mp4" muted data-start="3" data-duration="3" data-media-start="4" data-track-index="0"></video>
<div id="text" data-start="0" data-duration="4" data-track-index="1">Text</div>
</main>`,
    ),
    [fontRule],
  );
  const parsed = parseComposition(withMedia, emptyTimelineSettings(), {
    mediaLengths: new Map([["talk.mp4", 20]]),
  });
  const commands: CommandInput[] = [
    {
      type: "setTransition",
      from: "a",
      to: "b",
      transition: { duration: 30, alignment: "center" },
    },
    {
      type: "setClip",
      clipId: "a",
      scaleX: 1.5,
      rotation: 10,
      crop: { top: 4, right: 3, bottom: 2, left: 1 },
      style: { objectFit: "cover" },
      region: {
        effect: "zoom",
        box: { x: 0, y: 0, width: 0.5, height: 0.5 },
        in: 4,
      },
    },
    {
      type: "setKeyframe",
      clipId: "a",
      property: "opacity",
      frame: 0,
      value: 0,
    },
    {
      type: "setKeyframe",
      clipId: "a",
      property: "opacity",
      frame: 30,
      value: 1,
    },
    {
      type: "setClip",
      clipId: "text",
      style: { textAlign: "center", textTransform: "uppercase", fontSize: 40 },
    },
    {
      type: "insert",
      track: 2,
      at: 0,
      clip: {
        kind: "title",
        text: "Title",
        duration: 60,
        title: { font: "Example" },
      },
    },
  ];
  const origins = new Map<string, ClipOrigin>();
  const after = canonicalTimeline(
    applyAll(
      parsed.timeline,
      commands.map((value) => CommandSchema.parse(value)),
      {
        onCreate: (id, origin) => origins.set(id, origin),
        newId: countingIds,
      },
    ),
  );
  const generated = patchComposition(parsed, after, origins);
  for (const marker of [
    "titles",
    "transitions",
    "keyframe-style",
    "region-style",
    "track-stacking",
  ])
    expect(generated).toContain(`<style data-cutroom-${marker}`);
  expect(lintRootTimeline(generated, "index.html")).toEqual([]);
  const alternate = generated.replace(
    `<style data-cutroom-fonts>\n${fontRule}\n</style>\n`,
    "",
  );
  expect(lintRootTimeline(alternate, "Alternate.htm")).toEqual([]);
  expect(lintRootTimeline(declareTrackLayer(fresh), "index.html")).toEqual([]);

  const customized = generated
    .replace(
      `${fontRule}\n</style>`,
      `${fontRule}\nbody { background: red; }\n</style>`,
    )
    .replace("</style>", ".added { opacity: 0; }</style>");
  expect(
    lintRootTimeline(customized, "index.html").map(({ code }) => code),
  ).toEqual([
    "cutroom_root_timeline_stylesheet",
    "cutroom_root_timeline_stylesheet",
  ]);
});
