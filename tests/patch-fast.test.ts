import { expect, test } from "bun:test";
import { ensureHfIds } from "@hyperframes/parsers/hf-ids";
import {
  applyAll,
  canonicalTimeline,
  copyClips,
} from "../src/shared/timeline/apply";
import type { ClipOrigin } from "../src/shared/timeline/apply";
import {
  CommandSchema,
  emptyTimelineSettings,
} from "../src/shared/timeline/schema";
import type {
  CommandInput,
  Fps,
  TimelineSettings,
} from "../src/shared/timeline/schema";
import {
  applyTrackMix,
  compositionMarkup,
  historyComposition,
  parseComposition,
  patchComposition,
  reverseComposition,
  settingsOf,
  timelineReadbackMatches,
} from "../src/server/timeline/composition";
import type {
  CompositionScope,
  ParsedComposition,
} from "../src/server/timeline/composition";
import { readElementStyle } from "../src/server/timeline/style";
import {
  readClipSource,
  writeClipSource,
} from "../src/shared/timeline/clipTiming";
import { decode, encode, frames } from "../src/shared/timeline/piece";

const page = (body: string, head = "", attrs = 'data-duration="20"') =>
  `<!doctype html>
<html><head>${head}</head>
<body><main id="main" data-composition-id="main" data-width="1920" data-height="1080" ${attrs} data-fps="30">
${body}
</main></body></html>
`;

function runEdit(
  html: string,
  settings: TimelineSettings,
  commands: CommandInput[],
  {
    scope = "document",
    copied = [],
  }: { scope?: CompositionScope; copied?: string[] } = {},
) {
  const parsed = parseComposition(html, settings, { scope });
  const clipboards = new Map<string, ParsedComposition>();
  const copiedById = new Map<string, ReturnType<typeof copyClips>>();
  if (copied.length) {
    clipboards.set("clip", parsed);
    copiedById.set("clip", copyClips(parsed.timeline, copied));
  }
  const origins = new Map<string, ClipOrigin>();
  const edited = canonicalTimeline(
    applyAll(
      parsed.timeline,
      commands.map((command) => CommandSchema.parse(command)),
      {
        onCreate: (id, origin) => origins.set(id, origin),
        clipboards: copiedById,
      },
    ),
  );
  const patched = patchComposition(parsed, edited, origins, clipboards);
  const nextSettings = settingsOf(edited);
  const readBack = parseComposition(patched, nextSettings, {
    scope,
    fonts: parsed.fonts,
  });
  expect(timelineReadbackMatches(readBack.timeline, edited)).toBe(true);
  return { parsed, edited, patched, nextSettings, readBack };
}

test("folded track mix matches applyTrackMix readback across activation, split, insert, paste, authored groups, and return to unity", () => {
  const initial = page(
    `  <video id="v1" src="talk.mp4" data-start="0" data-duration="6" data-media-start="0" data-track-index="0"></video>
  <audio id="a1" src="music.wav" data-start="0" data-duration="6" data-media-start="0" data-track-index="1"></audio>`,
  );

  // 1. Activate track mix from unity: creates managed groups and mints exact data-hf-id matching ensureHfIds.
  const expectedHfIds = new Map(
    parseComposition(ensureHfIds(initial), emptyTimelineSettings()).elements,
  );
  const step1 = runEdit(initial, emptyTimelineSettings(), [
    { type: "setTrack", index: 1, volume: 0.7 },
  ]);
  expect(step1.patched).toContain(
    '<hf-audio-group id="cutroom-main-track-1" data-cutroom-track="1" data-volume="0.7"></hf-audio-group>',
  );
  expect(step1.readBack.elements.get("a1")!.attrs["data-audio-group"]).toBe(
    "cutroom-main-track-1",
  );
  expect(step1.readBack.elements.get("a1")!.attrs["data-hf-id"]).toBe(
    expectedHfIds.get("a1")!.attrs["data-hf-id"],
  );
  // Running applyTrackMix on the already-mixed output must be a byte-identical no-op.
  expect(applyTrackMix(step1.readBack)).toBe(step1.patched);

  // 2. Split on active track mix: newly split clips join managed groups and get exact minted data-hf-id.
  const step2 = runEdit(step1.patched, step1.nextSettings, [
    { type: "split", at: 90 },
  ]);
  const newAudio = step2.edited.clips.find(
    (clip) => clip.kind === "audio" && clip.id !== "a1",
  )!;
  expect(
    step2.readBack.elements.get(newAudio.id)!.attrs["data-audio-group"],
  ).toBe("cutroom-main-track-1");
  expect(step2.readBack.elements.get(newAudio.id)!.attrs["data-hf-id"]).toMatch(
    /^hf-/,
  );
  expect(applyTrackMix(step2.readBack)).toBe(step2.patched);

  // 3. Insert and paste onto non-unity track.
  const step3 = runEdit(
    step2.patched,
    step2.nextSettings,
    [
      {
        type: "insert",
        track: 1,
        at: 240,
        clip: { kind: "audio", src: "sfx.wav", duration: 60 },
      },
      { type: "paste", clipboardId: "clip", at: 360 },
    ],
    { copied: ["a1"] },
  );
  expect(applyTrackMix(step3.readBack)).toBe(step3.patched);
  for (const clip of step3.edited.clips) {
    if (clip.hasAudio) {
      expect(
        step3.readBack.elements.get(clip.id)!.attrs["data-audio-group"],
      ).toMatch(/^cutroom-main-track-/);
    }
  }

  // 4. Return track to unity: keeps managed group at volume 1; removing last audio video removes track-0 group.
  const step4 = runEdit(step3.patched, step3.nextSettings, [
    { type: "setTrack", index: 1, volume: 1 },
    {
      type: "remove",
      clipIds: step3.edited.clips
        .filter((clip) => clip.track === 0)
        .map((clip) => clip.id),
    },
  ]);
  expect(step4.patched).toContain('data-cutroom-track="1" data-volume="1"');
  expect(step4.patched).not.toContain('data-cutroom-track="0"');
  expect(applyTrackMix(step4.readBack)).toBe(step4.patched);
});

test("leaving an authored audio group onto a managed track removes the old attribute and appends the managed group", () => {
  const html = page(
    `  <hf-audio-group id="cutroom-main-track-1" data-cutroom-track="1" data-volume="0.8"></hf-audio-group>
  <hf-audio-group id="bgm" data-volume="0.5"></hf-audio-group>
  <audio id="a1" data-audio-group="bgm" src="a.wav" data-start="0" data-duration="5" data-media-start="0" data-track-index="1"></audio>`,
  );
  const settings = emptyTimelineSettings();
  settings.tracks = [
    {
      index: 1,
      kind: "audio",
      name: null,
      locked: false,
      autoSelect: true,
      syncLock: true,
      enabled: true,
      muted: false,
      solo: false,
      volume: 0.8,
      fx: [],
    },
  ];
  const { patched, readBack } = runEdit(html, settings, [
    { type: "routeAudioGroup", clipIds: ["a1"], group: null },
  ]);
  expect(patched).toContain(
    '<audio id="a1" src="a.wav" data-start="0" data-duration="5" data-media-start="0" data-track-index="1" data-audio-group="cutroom-main-track-1" data-hf-id="',
  );
  expect(applyTrackMix(readBack)).toBe(patched);
});

test("track mix works identically on sub-compositions, anonymous clips, and combined source grades", () => {
  const scene = `<template><div id="scene" data-composition-id="scene" data-width="1920" data-height="1080" data-duration="10" data-fps="30">
  <audio id="sa1" src="s.wav" data-start="0" data-duration="5" data-media-start="0" data-track-index="1"></audio>
</div></template>`;
  const sub = runEdit(
    scene,
    emptyTimelineSettings(),
    [
      { type: "setTrack", index: 1, volume: 0.5 },
      { type: "split", at: 60 },
    ],
    { scope: "sub-composition" },
  );
  expect(applyTrackMix(sub.readBack)).toBe(sub.patched);

  const anon = page(
    `  <audio src="anon1.wav" data-start="0" data-duration="5" data-media-start="0" data-track-index="1"></audio>
  <video id="v1" src="v.mp4" data-start="0" data-duration="5" data-media-start="0" data-track-index="0"></video>`,
  );
  const combined = runEdit(anon, emptyTimelineSettings(), [
    { type: "setTrack", index: 1, volume: 0.6 },
    {
      type: "setSourceGrade",
      src: "v.mp4",
      grade: { adjust: { exposure: 0.3 } },
    },
  ]);
  expect(combined.patched.indexOf("<hf-audio-group")).toBeLessThan(
    combined.patched.indexOf("<hf-color-group"),
  );
  expect(applyTrackMix(combined.readBack)).toBe(combined.patched);
});

test("canonicalTimeline preserves Clip reference identity for unchanged clips and updates on fps change", () => {
  const html = page(
    `  <video id="v1" src="a.mp4" muted data-start="0" data-duration="5" data-media-start="1" data-track-index="0"></video>
  <video id="v2" src="a.mp4" muted data-start="5" data-duration="5" data-media-start="6" data-track-index="0"></video>`,
  );
  const parsed = parseComposition(html, emptyTimelineSettings());
  const first = canonicalTimeline(parsed.timeline);
  expect(first).toBe(parsed.timeline);
  expect(first.clips[0]).toBe(parsed.timeline.clips[0]);
  expect(first.clips[1]).toBe(parsed.timeline.clips[1]);

  const renamed = canonicalTimeline(
    applyAll(first, [
      CommandSchema.parse({ type: "setClip", clipId: "v1", label: "Renamed" }),
    ]),
  );
  expect(renamed.clips[0]).not.toBe(first.clips[0]);
  expect(renamed.clips[1]).toBe(first.clips[1]);

  // Changing fps must not reuse a cached canonical entry from the previous rate.
  const ntsc = canonicalTimeline({
    ...first,
    fps: { num: 30000, den: 1001 },
  });
  expect(ntsc.fps).toEqual({ num: 30000, den: 1001 });
});

test("unchanged-clip fast skip still propagates track mute, source grades, dissolve partner flips, and lengthless startRefs", () => {
  const html = page(
    `  <video id="v1" src="a.mp4" data-start="0" data-duration="5" data-media-start="0" data-track-index="0"></video>
  <video id="v2" src="a.mp4" data-start="5" data-duration="5" data-media-start="5" data-track-index="0"></video>`,
  );
  const muted = runEdit(html, emptyTimelineSettings(), [
    { type: "setTrack", index: 0, muted: true },
  ]);
  expect(muted.readBack.elements.get("v1")!.attrs["data-cutroom-muted"]).toBe(
    "",
  );
  expect(muted.readBack.elements.get("v2")!.attrs["data-cutroom-muted"]).toBe(
    "",
  );

  const graded = runEdit(html, emptyTimelineSettings(), [
    {
      type: "setSourceGrade",
      src: "a.mp4",
      grade: { adjust: { contrast: 0.2 } },
    },
  ]);
  expect(graded.readBack.elements.get("v1")!.attrs["data-color-group"]).toBe(
    "grade-a",
  );
  expect(graded.readBack.elements.get("v2")!.attrs["data-color-group"]).toBe(
    "grade-a",
  );

  const dissolved = runEdit(html, emptyTimelineSettings(), [
    {
      type: "setTransition",
      from: "v1",
      to: "v2",
      transition: { kind: "dissolve", duration: 15, alignment: "center" },
    },
  ]);
  expect(
    dissolved.readBack.elements.get("v1")!.attrs["data-transition-out-under"],
  ).toBe("");

  const lengthless = page(
    `  <div id="bg" class="clip" data-start="0" data-track-index="0">BG</div>
  <video id="v1" src="a.mp4" muted data-start="0" data-duration="5" data-media-start="0" data-track-index="1"></video>
  <div id="after" class="clip" data-start="bg" data-duration="2" data-track-index="2">After</div>`,
    "",
    "",
  );
  const trimmed = runEdit(lengthless, emptyTimelineSettings(), [
    { type: "trim", clipId: "v1", edge: "end", to: 180, ripple: false },
  ]);
  expect(trimmed.readBack.elements.get("bg")!.attrs["data-duration"]).toBe("5");
  expect(trimmed.readBack.elements.get("after")!.attrs["data-start"]).toBe("0");
});

test("script/style ID reference extraction and descendant ID detection preserve exact restrictions", () => {
  const html = page(
    `  <div id="clip-1" class="clip" data-start="0" data-duration="2" data-track-index="0">A</div>
  <div id="clip-1-longer" class="clip" data-start="2" data-duration="2" data-track-index="0">B</div>
  <div id="clip-2" class="clip" data-start="4" data-duration="2" data-track-index="0">C</div>
  <div id="clip-3" class="clip" data-start="6" data-duration="2" data-track-index="0">D</div>
  <div id="clip-4" class="clip" data-start="8" data-duration="2" data-track-index="0">E</div>
  <div id="clip.dot" class="clip" data-start="10" data-duration="2" data-track-index="0">F</div>
  <div id="nested-tpl" class="clip" data-start="12" data-duration="2" data-track-index="0"><template><span id="inner-id">x</span></template></div>
  <div id="clean" class="clip" data-start="14" data-duration="2" data-track-index="0">G</div>`,
    `<style>#clip-1-longer { color: red; } #clip\\.dot { opacity: 1; }</style>
<script>
// don't miss "clip-2" after an apostrophe!
const a = 'clip-3';
const b = \`clip-4\`;
const c = "clip.dot";
</script>`,
  );
  const parsed = parseComposition(html, emptyTimelineSettings());
  const byId = new Map(parsed.timeline.clips.map((clip) => [clip.id, clip]));
  expect(byId.get("clip-1")!.sourceRestrictions?.copy).toBeUndefined();
  expect(byId.get("clip-1-longer")!.sourceRestrictions?.copy).toContain(
    "styled or animated by its id",
  );
  expect(byId.get("clip-2")!.sourceRestrictions?.copy).toContain(
    "styled or animated by its id",
  );
  expect(byId.get("clip-3")!.sourceRestrictions?.copy).toContain(
    "styled or animated by its id",
  );
  expect(byId.get("clip-4")!.sourceRestrictions?.copy).toContain(
    "styled or animated by its id",
  );
  expect(byId.get("clip.dot")!.sourceRestrictions?.copy).toContain(
    "styled or animated by its id",
  );
  expect(byId.get("nested-tpl")!.sourceRestrictions?.copy).toContain(
    "contains elements with ids",
  );
  expect(byId.get("clean")!.sourceRestrictions?.copy).toBeUndefined();
});

test("readElementStyle cache returns frozen identical values across gradients and shadows", () => {
  const css =
    "color: #ff8800; font-size: 32px; background: linear-gradient(45deg, #112233, #445566); filter: drop-shadow(2px 4px 6px #000000) blur(3px)";
  const first = readElementStyle(css);
  const second = readElementStyle(css);
  expect(first).toBe(second);
  expect(Object.isFrozen(first)).toBe(true);
  expect(Object.isFrozen(first.shadow)).toBe(true);
  expect(Object.isFrozen(first.fill)).toBe(true);
  expect(first).toEqual({
    color: "#ff8800",
    fontSize: 32,
    fill: { angle: 45, from: "#112233", to: "#445566" },
    shadow: { x: 2, y: 4, blur: 6, color: "#000000" },
    blur: 3,
  });
});

test("constant-rate fast path in parseComposition matches BigInt encode(decode(...)) across rates and frame grids", () => {
  const fpsList: { attr: string; fps: Fps }[] = [
    { attr: "30", fps: { num: 30, den: 1 } },
    { attr: "60", fps: { num: 60, den: 1 } },
    { attr: "24", fps: { num: 24, den: 1 } },
    { attr: "30000/1001", fps: { num: 30000, den: 1001 } },
    { attr: "24000/1001", fps: { num: 24000, den: 1001 } },
  ];
  const rates = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
  const startFrames = [0, 1, 2, 7, 30, 91, 1001, 54321];
  const mediaStarts = [
    0, 0.000001, 0.016666, 0.016667, 0.033333, 1.234567, 123.456789,
  ];

  for (const { attr, fps } of fpsList) {
    const tags: string[] = [];
    const expected: number[] = [];
    let index = 0;
    for (const rate of rates) {
      for (const startFrame of startFrames) {
        const startSec = (startFrame * fps.den) / fps.num;
        const startAttr = Number(startSec.toFixed(6));
        for (const mediaStart of mediaStarts) {
          const id = `c-${index++}`;
          tags.push(
            `  <video id="${id}" src="a.mp4" muted data-start="${startAttr}" data-duration="2" data-media-start="${mediaStart}" data-playback-rate="${rate}" data-track-index="0"></video>`,
          );
          const decoded = readClipSource({
            playbackRate: rate,
            mediaStart,
            automation: null,
          });
          const begin = frames(startFrame, fps);
          const ref = writeClipSource(
            decoded,
            encode(
              decode(decoded.stored, decoded.curve, begin, fps),
              decoded.curve,
              begin,
              fps,
            ),
          );
          expected.push(ref.mediaStart);
        }
      }
    }
    const html = `<main id="main" data-composition-id="main" data-duration="5000" data-fps="${attr}">\n${tags.join("\n")}\n</main>`;
    const parsed = parseComposition(html, emptyTimelineSettings());
    const byId = new Map(parsed.timeline.clips.map((clip) => [clip.id, clip]));
    for (let i = 0; i < expected.length; i++) {
      expect(Object.is(byId.get(`c-${i}`)!.mediaStart, expected[i])).toBe(true);
    }
  }
});

test("selective undo (reverseComposition) reverses independent edits cleanly with keyframes, transitions, and track mix", () => {
  const initial = page(
    `  <hf-audio-group id="cutroom-main-track-1" data-cutroom-track="1" data-volume="0.75"></hf-audio-group>
  <video id="v1" data-hf-id="hf-v001" src="a.mp4" muted style="opacity: 1" data-start="0" data-duration="5" data-media-start="0" data-track-index="0"></video>
  <audio id="a1" data-hf-id="hf-a001" src="a.mp4" data-audio-group="cutroom-main-track-1" data-start="0" data-duration="5" data-media-start="0" data-track-index="1"></audio>`,
  );
  const settings = emptyTimelineSettings();
  settings.tracks = [
    {
      index: 0,
      kind: "video",
      name: null,
      locked: false,
      autoSelect: true,
      syncLock: true,
      enabled: true,
      muted: false,
      solo: false,
      volume: 1,
      fx: [],
    },
    {
      index: 1,
      kind: "audio",
      name: null,
      locked: false,
      autoSelect: true,
      syncLock: true,
      enabled: true,
      muted: false,
      solo: false,
      volume: 0.75,
      fx: [],
    },
  ];
  const step1 = runEdit(initial, settings, [
    { type: "setClip", clipId: "v1", opacity: 0.5 },
  ]);
  const step2 = runEdit(step1.patched, step1.nextSettings, [
    { type: "setClip", clipId: "a1", label: "Narration" },
  ]);
  const reversed = reverseComposition(
    historyComposition(compositionMarkup(initial, "document"))!,
    historyComposition(compositionMarkup(step1.patched, "document"))!,
    historyComposition(compositionMarkup(step2.patched, "document"))!,
    () => false,
  );
  expect(reversed).not.toBeNull();
  const parsed = parseComposition(reversed!.source, step2.nextSettings);
  expect(parsed.timeline.clips.find((c) => c.id === "v1")!.opacity).toBe(1);
  expect(parsed.timeline.clips.find((c) => c.id === "a1")!.label).toBe(
    "Narration",
  );
});

test("CRLF-authored media joining a managed audio group preserves exact ensureHfIds identity", () => {
  const crlfHtml = [
    "<!doctype html>",
    "<html><head></head><body>",
    '<main id="main" data-composition-id="main" data-width="1920" data-height="1080" data-duration="5" data-fps="30">',
    '  <audio id="a1" src="voice.wav" style="opacity: 1;\r\n  display: block" data-start="0" data-duration="5" data-media-start="0" data-track-index="0"></audio>',
    "</main></body></html>",
    "",
  ].join("\r\n");
  const expectedId = parseComposition(
    ensureHfIds(crlfHtml),
    emptyTimelineSettings(),
  ).elements.get("a1")!.attrs["data-hf-id"];
  expect(expectedId).toBeTruthy();

  const { readBack } = runEdit(crlfHtml, emptyTimelineSettings(), [
    { type: "setTrack", index: 0, volume: 0.6 },
  ]);
  expect(readBack.elements.get("a1")!.attrs["data-hf-id"]).toBe(expectedId);
});
