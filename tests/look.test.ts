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
} from "../src/server/timeline/composition";
import { planPreviewPipeline } from "../src/server/hyperframes/pipelinePlan";
import { frameLayersAt } from "../src/client/pipeline/layers";
import { editLabel } from "../src/shared/timeline/labels";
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
  const element = html.match(/<div id="cutroom-look"[^>]*>/)?.[0];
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
      frameLayersAt(timeline, plan, frame)?.adjustments?.map(
        ({ clip }) => clip.id,
      ),
    ).toEqual(["cutroom-look"]);
});

test("the look's edits read as the look's in history and review", () => {
  const label = (input: CommandInput) =>
    editLabel([CommandSchema.parse(input)], undefined, "");
  expect(label({ type: "setLook", grade: { adjust: { contrast: 0.1 } } })).toBe(
    "Set contrast to 0.1 for the look",
  );
  expect(label({ type: "setLook", grade: null })).toBe("Removed the look");
});
