import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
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
} from "../src/server/timeline/composition";
import { planPreviewPipeline } from "../src/server/hyperframes/pipelinePlan";
import { planDirectExport } from "../src/server/hyperframes/directPlan";
import { createTranscriptService } from "../src/server/transcript/service";
import { projectFixture } from "./project-fixture";
import { frameLayersAt } from "../src/client/pipeline/layers";
import { canBecomeLook, layerToLook } from "../src/shared/timeline/look";
import { GradeSchema } from "../src/shared/timeline/grade";
import { editLabel } from "../src/shared/timeline/labels";
import { editReply } from "../src/server/mcp/timelineReply";
import { countingIds } from "./clip-ids";

const fps = { num: 30, den: 1 };
const fill = "position:absolute;inset:0;width:100%;height:100%";

/** Two shots on V1, a title on V2 and the talk's sound on A1. */
const page = `<!doctype html><html><head><style>html,body{margin:0;background:#111}</style></head><body><main id="main" data-composition-id="main" data-width="1920" data-height="1080" data-duration="6" data-fps="30">
<video id="a" src="talk.mp4" muted data-start="0" data-duration="3" data-media-start="0" data-track-index="0" style="${fill}"></video>
<video id="b" src="talk.mp4" muted data-start="3" data-duration="3" data-media-start="10" data-track-index="0" style="${fill}"></video>
<div id="title" class="clip" data-start="1" data-duration="2" data-track-index="1">Name</div>
<audio id="voice" src="talk.mp4" data-start="0" data-duration="6" data-track-index="2"></audio>
</main></body></html>`;

function edit(html: string, commands: CommandInput[]) {
  const parsed = parseComposition(html, emptyTimelineSettings());
  const origins = new Map<string, ClipOrigin>();
  const timeline = canonicalTimeline(
    applyAll(
      parsed.timeline,
      commands.map((command) => CommandSchema.parse(command)),
      { onCreate: (id, origin) => origins.set(id, origin), newId: countingIds },
    ),
  );
  return patchComposition(parsed, timeline, origins);
}

const look = { adjust: { temperature: 0.2, contrast: 0.1 } };

/** The look's element as written, and the timeline the source reads back as. */
function read(html: string) {
  const element = html.match(/<div [^>]*id="cutroom-look"[^>]*>/)?.[0];
  const attribute = (name: string) =>
    element?.match(new RegExp(`${name}="([^"]*)"`))?.[1];
  return {
    timeline: parseComposition(html, emptyTimelineSettings()).timeline,
    start: attribute("data-start"),
    duration: Number(attribute("data-duration")),
    track: Number(attribute("data-track-index")),
  };
}

test("the look is written once above every track and never becomes a clip or a track", () => {
  const graded = edit(page, [{ type: "setLook", grade: look }]);
  const { timeline, start, duration, track } = read(graded);
  expect(timeline.look).toEqual(look);
  expect(timeline.clips.map(({ id }) => id)).toEqual([
    "a",
    "b",
    "title",
    "voice",
  ]);
  expect(timeline.tracks.map(({ index }) => index)).toEqual([0, 1, 2]);
  expect([start, duration, track]).toEqual(["0", 6, 3]);
  // It is an adjustment layer, so the native viewer and the export grade it as one.
  expect(graded).toContain("data-cutroom-adjustment");
  // A second change edits the same element.
  const warmer = edit(graded, [
    { type: "setLook", grade: { adjust: { temperature: 0.4 } } },
  ]);
  expect(warmer.match(/id="cutroom-look"/g)).toHaveLength(1);
  expect(read(warmer).timeline.look?.adjust).toEqual({
    temperature: 0.4,
    contrast: 0.1,
  });
  // Null takes it out of the source.
  const plain = edit(graded, [{ type: "setLook", grade: null }]);
  expect(plain).not.toContain("cutroom-look");
  expect(read(plain).timeline.look).toBeUndefined();
});

test("the look keeps a hand-written root's length string, so the preview never clamps it", () => {
  // 181 frames at 30 fps, written at full precision rather than Cutroom's six decimals.
  const authored = page.replace(
    'data-duration="6"',
    'data-duration="6.033333333333333"',
  );
  const root = (html: string) =>
    html.match(/<main [^>]*data-duration="([^"]*)"/)?.[1];
  const look = (html: string) =>
    html.match(/<div [^>]*id="cutroom-look"[^>]*data-duration="([^"]*)"/)?.[1];
  let html = edit(authored, [
    { type: "setLook", grade: { adjust: { contrast: 0.1 } } },
  ]);
  expect(look(html)).toBe("6.033333333333333");
  html = edit(html, [{ type: "split", at: 45 }]);
  expect([root(html), look(html)]).toEqual([
    "6.033333333333333",
    "6.033333333333333",
  ]);
  html = edit(html, [{ type: "remove", clipIds: ["b"], ripple: true }]);
  expect(root(html)).not.toBe("6.033333333333333");
  expect(look(html)).toBe(root(html));
});

test("razor, ripple delete, insert and append leave the look covering the whole timeline", () => {
  let html = edit(page, [{ type: "setLook", grade: look }]);
  const steps: ((timeline: Timeline, lookTrack: number) => CommandInput)[] = [
    () => ({ type: "split", at: 45 }),
    () => ({ type: "remove", clipIds: ["title"], ripple: true }),
    () => ({
      type: "insert",
      mode: "insert",
      track: 0,
      at: 30,
      clip: { kind: "video", src: "broll.mp4", duration: 60 },
    }),
    // Append at the end of the timeline as it stands.
    ({ duration }) => ({
      type: "insert",
      track: 0,
      at: duration,
      clip: { id: "end", kind: "video", src: "end.mp4", duration: 90 },
    }),
    // A title on the track index the look sits at lands under it.
    (_, track) => ({
      type: "insert",
      track,
      at: 0,
      clip: { id: "top", kind: "title", text: "Top", duration: 30 },
    }),
  ];
  for (const step of steps) {
    const before = read(html);
    html = edit(html, [step(before.timeline, before.track)]);
    const { timeline, start, duration, track } = read(html);
    expect(timeline.look).toEqual(look);
    expect(start).toBe("0");
    expect(Math.round(duration * 30)).toBe(timeline.duration);
    expect(track).toBe(
      Math.max(...timeline.tracks.map(({ index }) => index)) + 1,
    );
    expect(timeline.clips.some(({ id }) => id === "cutroom-look")).toBe(false);
  }
  const { timeline, duration, track } = read(html);
  const end = timeline.clips.find(({ id }) => id === "end")!;
  expect(Math.round(duration * 30)).toBe(end.start + end.duration);
  expect(track).toBeGreaterThan(
    timeline.clips.find(({ id }) => id === "top")!.track,
  );
});

test("Make this the look moves a layer's whole grade into the look and takes the layer and its track", () => {
  const full = GradeSchema.parse({
    intensity: 0.9,
    adjust: { temperature: 0.2, contrast: 0.1, saturation: -0.05 },
    wheels: { shadows: { hue: 200, amount: 0.2, level: -0.05 } },
    curves: {
      master: [
        [0, 0],
        [0.5, 0.56],
        [1, 1],
      ],
    },
    hueCurves: {
      hueVsSaturation: [
        [0, 0],
        [120, 0.3],
        [240, 0],
      ],
    },
    secondaries: [
      {
        key: { hue: { center: 30, range: 20, softness: 10 } },
        correction: { saturation: 0.2 },
      },
    ],
    lut: { src: "luts/film.cube", intensity: 0.7 },
  });
  const layered = edit(page, [
    { type: "setTrack", index: 3, kind: "video" },
    {
      type: "insert",
      at: 0,
      track: 3,
      clip: { kind: "adjustment", id: "grade-all", duration: 180 },
    },
    { type: "setClip", clipId: "grade-all", grade: full },
  ]);
  const before = parseComposition(layered, emptyTimelineSettings()).timeline;
  const layer = before.clips.find(({ id }) => id === "grade-all")!;
  expect(canBecomeLook(before, layer)).toBe(true);
  const { timeline } = parseComposition(
    edit(layered, layerToLook(before, layer)),
    emptyTimelineSettings(),
  );
  expect(timeline.look).toEqual(full);
  expect(timeline.clips.some(({ id }) => id === "grade-all")).toBe(false);
  expect(timeline.tracks.some(({ index }) => index === 3)).toBe(false);
  // There is a look now: reset it before making another.
  expect(
    canBecomeLook({ ...before, look: { adjust: { contrast: 0.2 } } }, layer),
  ).toBe(false);
  expect(canBecomeLook(before, { ...layer, opacity: 0.5 })).toBe(false);
});

test("the footage pipeline grades the look over every frame, an appended clip's included", () => {
  const graded = edit(page, [{ type: "setLook", grade: look }]);
  const appended = edit(graded, [
    {
      type: "insert",
      track: 0,
      at: 180,
      clip: { kind: "video", src: "end.mp4", duration: 60 },
    },
  ]).replace(/<div id="title"[^>]*>Name<\/div>\n/, "");
  const plan = planPreviewPipeline(appended, fps);
  if ("reason" in plan) throw new Error(plan.reason);
  const { timeline } = parseComposition(appended, emptyTimelineSettings());
  for (const frame of [0, 100, 239])
    expect(
      frameLayersAt(timeline, plan, frame, true)?.adjustments?.map(
        ({ clip }) => clip.id,
      ),
    ).toEqual(["cutroom-look"]);
});

test("on a title frame the pipeline keeps the footage under the look unless the browser can grade the title too", () => {
  const graded = edit(page, [{ type: "setLook", grade: look }]);
  const plan = planPreviewPipeline(graded, fps);
  if ("reason" in plan) throw new Error(plan.reason);
  const { timeline } = parseComposition(graded, emptyTimelineSettings());
  // With HTML-in-Canvas the native compositor grades the title with the footage.
  expect(frameLayersAt(timeline, plan, 45, true)).toBeNull();
  const plain = frameLayersAt(timeline, plan, 45, false);
  expect(plain?.pictures.map(({ clip }) => clip.id)).toEqual(["a"]);
  expect(plain?.adjustments?.map(({ clip }) => clip.id)).toEqual([
    "cutroom-look",
  ]);
  expect(plain?.htmlUngraded).toEqual(["cutroom-look"]);
  expect(
    frameLayersAt(timeline, plan, 15, false)?.htmlUngraded,
  ).toBeUndefined();
});

test("a video the pipeline cannot draw under the look leaves its frames to HyperFrames, ungraded as a whole", () => {
  // Starting between frames, the shot is HyperFrames' to draw.
  const between = page
    .replace(
      'data-start="3" data-duration="3"',
      'data-start="3.0123" data-duration="2.9877"',
    )
    .replace(/<div id="title"[^>]*>Name<\/div>\n/, "");
  const graded = edit(between, [{ type: "setLook", grade: look }]);
  const plan = planPreviewPipeline(graded, fps);
  if ("reason" in plan) throw new Error(plan.reason);
  const { timeline } = parseComposition(graded, emptyTimelineSettings());
  expect(
    frameLayersAt(timeline, plan, 15, false)?.htmlUngraded,
  ).toBeUndefined();
  expect(frameLayersAt(timeline, plan, 120, false)).toBeNull();
});

test("only an adjustment with a title beneath it reports the title as ungraded", () => {
  // A tint on V2 under the title, now on V3, and the look over both.
  const layered = page
    .replace('data-track-index="1">Name', 'data-track-index="3">Name')
    .replace(
      "<audio",
      `<div id="tint" class="clip" data-start="0" data-duration="3" data-track-index="1" data-cutroom-adjustment data-color-grading='{"adjust":{"tint":0.3}}'></div>\n<audio`,
    );
  const graded = edit(layered, [{ type: "setLook", grade: look }]);
  const plan = planPreviewPipeline(graded, fps);
  if ("reason" in plan) throw new Error(plan.reason);
  const { timeline } = parseComposition(graded, emptyTimelineSettings());
  const plain = frameLayersAt(timeline, plan, 45, false);
  expect(plain?.adjustments?.map(({ clip }) => clip.id)).toEqual([
    "tint",
    "cutroom-look",
  ]);
  expect(plain?.htmlUngraded).toEqual(["cutroom-look"]);
});

test("an export with a look draws the footage from source, with the look's grade in FFmpeg", () => {
  const graded = edit(page, [{ type: "setLook", grade: look }]).replace(
    /<div id="title"[^>]*>Name<\/div>\n/,
    "",
  );
  const plan = planDirectExport(graded, fps, null);
  if ("reason" in plan) throw new Error(plan.reason);
  expect(
    plan.segments.map((segment) =>
      segment.kind === "source"
        ? [segment.start, segment.end, segment.adjustments]
        : segment.kind,
    ),
  ).toEqual([
    [0, 90, [look]],
    [90, 180, [look]],
  ]);
});

/** A Script cut leaves an empty anchor and stamps `data-hf-id` on every element, the look's too. */
test("script cuts and restores keep the look as long as the timeline, in the viewer and the export from source", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store, fixture.editInWindow);
  try {
    const project = await fixture.store.create({ name: "Look script cut" });
    const index = join(project.path, "index.html");
    // Shot a holds the talk's words, from 1 s to 4 s of talk.mp4; shot b follows it and ends the timeline.
    await writeFile(
      index,
      edit(
        page
          .replace('data-media-start="0"', 'data-media-start="1"')
          .replace(/<audio id="voice"[^>]*><\/audio>\n/, "")
          .replace(/<div id="title"[^>]*>Name<\/div>\n/, ""),
        [{ type: "setLook", grade: look }],
      ),
    );
    await writeFile(join(project.path, "talk.mp4"), "media");
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "talk.mp4",
      elementId: "a",
      language: "en",
      words: [
        { id: "one", text: "Keep", start: 1, end: 2 },
        { id: "two", text: "this", start: 2, end: 3 },
        { id: "three", text: "too", start: 3, end: 4 },
      ],
    });
    const lengths = async () => {
      const { timeline, duration } = read(await readFile(index, "utf8"));
      const end = Math.max(
        ...timeline.clips.map((clip) => clip.start + clip.duration),
      );
      return [timeline.duration, end, Math.round(duration * 30)];
    };
    await service.cutWords(project, transcript.id, {
      action: "cut",
      wordIds: ["two"],
    });
    expect(await lengths()).toEqual([150, 150, 150]);
    const cut = await readFile(index, "utf8");
    const pipeline = planPreviewPipeline(cut, fps);
    expect("reason" in pipeline ? pipeline.reason : "on").toBe("on");
    const exported = planDirectExport(cut, fps, null);
    expect(
      "reason" in exported
        ? exported.reason
        : exported.segments.map((segment) => segment.kind),
    ).toEqual(["source", "source", "source"]);
    // Cutting the first word marks where the piece's settings began; neither path refuses it.
    await service.cutWords(project, transcript.id, {
      action: "cut",
      wordIds: ["one"],
    });
    expect(await lengths()).toEqual([120, 120, 120]);
    const trimmed = await readFile(index, "utf8");
    const trimmedPipeline = planPreviewPipeline(trimmed, fps);
    expect(
      "reason" in trimmedPipeline
        ? trimmedPipeline.reason
        : trimmedPipeline.hyperframes,
    ).toEqual({});
    const trimmedExport = planDirectExport(trimmed, fps, null);
    expect(
      "reason" in trimmedExport
        ? trimmedExport.reason
        : trimmedExport.segments.map((segment) => segment.kind),
    ).toEqual(["source", "source"]);
    await service.cutWords(project, transcript.id, {
      action: "restore",
      wordIds: ["one", "two"],
    });
    expect(await lengths()).toEqual([180, 180, 180]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("the look's edits read as the look's in history and review", () => {
  const label = (input: CommandInput) =>
    editLabel([CommandSchema.parse(input)], undefined, "");
  expect(label({ type: "setLook", grade: { adjust: { contrast: 0.1 } } })).toBe(
    "Set contrast to 0.1 for the look",
  );
  expect(label({ type: "setLook", grade: null })).toBe("Removed the look");
  // An agent's timeline_edit reply carries the look it changed.
  const view = (html: string, revision: string) => ({
    composition: "index.html",
    revision,
    timeline: read(html).timeline,
  });
  const graded = edit(page, [{ type: "setLook", grade: look }]);
  const reply = (from: string, to: string) =>
    editReply(view(from, "a"), view(to, "b"), false).changes;
  expect(reply(page, graded).look).toEqual(look);
  expect(reply(graded, page).look).toBeNull();
  expect(reply(page, page)).not.toHaveProperty("look");
});
