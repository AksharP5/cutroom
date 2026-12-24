import { expect, test } from "bun:test";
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
import type { CommandInput } from "../src/shared/timeline/schema";
import {
  parseComposition,
  patchComposition,
} from "../src/server/timeline/composition";
import { planDirectExport } from "../src/server/hyperframes/directPlan";
import { planPreviewPipeline } from "../src/server/hyperframes/pipelinePlan";
import { countingIds } from "./clip-ids";

const fps = { num: 30, den: 1 };
const fill = "position:absolute;inset:0;width:100%;height:100%";

/** Two camera pieces on V1 with the screen capture between them. */
const page = `<!doctype html><html><head><style>html,body{margin:0;background:#111}</style></head><body><main id="main" data-composition-id="main" data-width="1920" data-height="1080" data-duration="9" data-fps="30">
<video id="cam" src="camera.mkv" muted data-start="0" data-duration="3" data-media-start="0" data-track-index="0" style="${fill}"></video>
<video id="screen" src="screen.mp4" muted data-start="3" data-duration="3" data-media-start="0" data-track-index="0" style="${fill}"></video>
<video id="cam-2" src="camera.mkv" muted data-start="6" data-duration="3" data-media-start="10" data-track-index="0" style="${fill}"></video>
</main></body></html>`;

function edit(html: string, commands: CommandInput[], copied?: string) {
  const parsed = parseComposition(html, emptyTimelineSettings());
  const snapshot = copied && parseComposition(copied, emptyTimelineSettings());
  const origins = new Map<string, ClipOrigin>();
  const timeline = canonicalTimeline(
    applyAll(
      parsed.timeline,
      commands.map((command) => CommandSchema.parse(command)),
      {
        onCreate: (id, origin) => origins.set(id, origin),
        newId: countingIds,
        clipboards: new Map(
          snapshot ? [["copy", copyClips(snapshot.timeline, ["cam"])]] : [],
        ),
      },
    ),
  );
  const written = patchComposition(
    parsed,
    timeline,
    origins,
    new Map(snapshot ? [["copy", snapshot]] : []),
  );
  return {
    html: written,
    intended: timeline,
    timeline: parseComposition(written, emptyTimelineSettings()).timeline,
  };
}

const grades = (html: string) =>
  Object.fromEntries(
    parseComposition(html, emptyTimelineSettings()).timeline.clips.map(
      (clip) => [clip.id, [clip.grade, clip.gradeFrom ?? null]],
    ),
  );

const warm = { adjust: { temperature: 0.2 } };

test("pasting replaces the source correction only on the named shots", () => {
  const grade = { adjust: { contrast: 0.3 } };
  const clipIds = ["cam", "screen"];
  const pasted = edit(page, [
    { type: "setSourceGrade", src: "camera.mkv", grade: warm },
    { type: "pasteGrade", clipIds, grade },
  ]);
  expect(grades(pasted.html)).toEqual({
    cam: [grade, null],
    screen: [grade, null],
    "cam-2": [warm, "source"],
  });
  const reset = edit(pasted.html, [
    { type: "pasteGrade", clipIds, grade: null },
  ]);
  expect(grades(reset.html)).toEqual({
    cam: [warm, "source"],
    screen: [null, null],
    "cam-2": [warm, "source"],
  });
});

test("a source grade colours every clip of its file through one colour group, splits and new clips included", () => {
  const graded = edit(page, [
    { type: "setSourceGrade", src: "camera.mkv", grade: warm },
  ]);
  expect(graded.html.match(/<hf-color-group[^>]*>/g)).toHaveLength(1);
  expect(graded.html.match(/data-color-group="grade-camera"/g)).toHaveLength(2);
  expect(graded.timeline.sourceGrades).toEqual({ "camera.mkv": warm });
  expect(grades(graded.html)).toEqual({
    cam: [warm, "source"],
    screen: [null, null],
    "cam-2": [warm, "source"],
  });

  const cut = edit(graded.html, [
    { type: "split", at: 60, clipIds: ["cam"] },
    {
      type: "insert",
      track: 0,
      at: 270,
      clip: { kind: "video", src: "camera.mkv", duration: 30 },
    },
  ]);
  expect(cut.timeline).toEqual(cut.intended);
  const camera = cut.timeline.clips.filter(
    ({ src, kind }) => src === "camera.mkv" && kind === "video",
  );
  expect(camera.map(({ grade, gradeFrom }) => [grade, gradeFrom])).toEqual(
    Array(4).fill([warm, "source"]),
  );

  const tinted = edit(cut.html, [
    {
      type: "setSourceGrade",
      src: "camera.mkv",
      grade: { adjust: { tint: 0.1 } },
    },
  ]);
  expect(tinted.html.match(/data-color-grading/g)).toHaveLength(1);
  expect(
    tinted.timeline.clips
      .filter(({ src, kind }) => src === "camera.mkv" && kind === "video")
      .map(({ grade }) => grade),
  ).toEqual(Array(4).fill({ adjust: { temperature: 0.2, tint: 0.1 } }));

  const removed = edit(tinted.html, [
    { type: "setSourceGrade", src: "camera.mkv", grade: null },
  ]);
  expect(removed.html).not.toContain("color-group");
  expect(removed.timeline.clips.every(({ grade }) => grade === null)).toBe(
    true,
  );
});

test("a clip's own grade starts from the source grade and null returns it to the source", () => {
  const graded = edit(page, [
    { type: "setSourceGrade", src: "camera.mkv", grade: warm },
    { type: "setClip", clipId: "cam", grade: { adjust: { exposure: 0.5 } } },
  ]);
  expect(graded.timeline).toEqual(graded.intended);
  const own = { adjust: { temperature: 0.2, exposure: 0.5 } };
  expect(grades(graded.html).cam).toEqual([own, null]);
  // The clip keeps its own grade through a change to the source's.
  const changed = edit(graded.html, [
    {
      type: "setSourceGrade",
      src: "camera.mkv",
      grade: { adjust: { tint: 0.1 } },
    },
  ]);
  expect(grades(changed.html).cam).toEqual([own, null]);
  const reset = edit(changed.html, [
    { type: "setClip", clipId: "cam", grade: null },
  ]);
  expect(grades(reset.html).cam).toEqual([
    { adjust: { temperature: 0.2, tint: 0.1 } },
    "source",
  ]);
});

test("an authored colour group keeps its restriction while Cutroom's own groups lose it", () => {
  const authored = page
    .replace(
      'data-fps="30">',
      `data-fps="30">\n<hf-color-group id="look" data-color-grading='{"adjust":{"tint":0.1}}'></hf-color-group>`,
    )
    .replace(
      '<video id="screen"',
      '<video id="screen" data-color-group="look"',
    );
  const graded = edit(authored, [
    { type: "setSourceGrade", src: "camera.mkv", grade: warm },
  ]);
  const clips = new Map(graded.timeline.clips.map((clip) => [clip.id, clip]));
  expect(clips.get("cam")?.sourceRestrictions?.grade).toBeUndefined();
  expect(clips.get("screen")?.sourceRestrictions?.grade).toBe(
    "It takes its grade from a colour group. Edit the group in the source.",
  );
});

test("export and the footage pipeline draw source-graded clips from source, with the group's grade", () => {
  const { html } = edit(page, [
    { type: "setSourceGrade", src: "camera.mkv", grade: warm },
  ]);
  const plan = planDirectExport(html, fps, null);
  if ("reason" in plan) throw new Error(plan.reason);
  expect(
    plan.segments.map((segment) =>
      segment.kind === "source" ? [segment.start, segment.grade ?? null] : null,
    ),
  ).toEqual([
    [0, warm],
    [90, null],
    [180, warm],
  ]);
  const pipeline = planPreviewPipeline(html, fps);
  if ("reason" in pipeline) throw new Error(pipeline.reason);
  expect(pipeline.hyperframes).toEqual({});
});

test("a pasted clip follows the file's source grade as it is now, or none once it is gone", () => {
  const graded = edit(page, [
    { type: "setSourceGrade", src: "camera.mkv", grade: warm },
  ]).html;
  const tint = { adjust: { temperature: 0.2, tint: 0.1 } };
  const changed = edit(graded, [
    {
      type: "setSourceGrade",
      src: "camera.mkv",
      grade: { adjust: { tint: 0.1 } },
    },
  ]).html;
  const paste = { type: "paste", clipboardId: "copy", at: 270 } as const;
  const pasted = edit(changed, [paste], graded);
  expect(pasted.timeline).toEqual(pasted.intended);
  expect(grades(pasted.html)["cam-2"]).toEqual([tint, "source"]);

  const ungraded = edit(graded, [
    { type: "setSourceGrade", src: "camera.mkv", grade: null },
  ]).html;
  const loose = edit(ungraded, [paste], graded);
  expect(loose.timeline).toEqual(loose.intended);
  expect(loose.html).not.toContain("data-color-group");
});

test("a first source grade is refused while a piece of the file is on a locked track", () => {
  const { timeline } = parseComposition(page, emptyTimelineSettings());
  const locked = {
    ...timeline,
    tracks: timeline.tracks.map((track) => ({ ...track, locked: true })),
  };
  expect(() =>
    applyAll(locked, [
      CommandSchema.parse({
        type: "setSourceGrade",
        src: "camera.mkv",
        grade: warm,
      }),
    ]),
  ).toThrow("Track 0 is locked.");
});

test("a still frozen in the same edit as a first source grade keeps that grade", () => {
  const frozen = edit(page, [
    { type: "setSourceGrade", src: "camera.mkv", grade: warm },
    { type: "freeze", clipId: "cam", at: 30, mode: "replace" },
  ]);
  expect(frozen.timeline).toEqual(frozen.intended);
  const still = frozen.timeline.clips.find(({ kind }) => kind === "image");
  expect([still?.grade, still?.gradeFrom]).toEqual([warm, undefined]);
});
