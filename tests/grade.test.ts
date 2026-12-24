import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bakeHfColorGradingCube } from "@hyperframes/core";
import {
  HF_COLOR_GRADING_EFFECT_APPLY_DEFAULTS,
  normalizeHfColorGrading,
  serializeHfColorGrading,
} from "@hyperframes/core/color-grading";
import { z } from "zod";
import { applyAll, canonicalTimeline } from "../src/shared/timeline/apply";
import type { ClipOrigin } from "../src/shared/timeline/apply";
import {
  CommandSchema,
  emptyTimelineSettings,
} from "../src/shared/timeline/schema";
import type { CommandInput } from "../src/shared/timeline/schema";
import { gradeForPaste, readGrade } from "../src/shared/timeline/grade";
import { editLabel } from "../src/shared/timeline/labels";
import type { Grade } from "../src/shared/timeline/grade";
import {
  parseComposition,
  patchComposition,
  settingsOf,
  timelineContent,
} from "../src/server/timeline/composition";
import { planDirectExport } from "../src/server/hyperframes/directPlan";
import { planPreviewPipeline } from "../src/server/hyperframes/pipelinePlan";
import {
  composeCubes,
  readBakedGrade,
  readCube,
  saveLut,
  writeBakedGrade,
  writeCube,
} from "../src/server/grade/luts";
import { createGradeRoutes } from "../src/server/grade/routes";
import { countingIds } from "./clip-ids";
import { projectFixture } from "./project-fixture";
import { applyFilmGrade } from "../src/client/timeline/filmGradeLookup";

test("a filmstrip cube interpolates the eight corners and keeps alpha", () => {
  const cube = Uint8Array.from([
    0, 30, 5, 255, 0, 30, 5, 255, 0, 190, 5, 255, 0, 190, 5, 255, 0, 30, 245,
    255, 0, 30, 245, 255, 0, 190, 245, 255, 255, 190, 245, 255,
  ]);
  const pixels = new Uint8ClampedArray([
    51, 102, 153, 128, 255, 255, 255, 255, 0, 0, 0, 0,
  ]);
  applyFilmGrade(pixels, cube, 2);
  expect([...pixels]).toEqual([
    12, 94, 149, 128, 255, 190, 245, 255, 0, 0, 0, 0,
  ]);
});

const page = (body: string) =>
  `<!doctype html>\n<html><head></head>\n<body><main id="main" data-composition-id="main" data-width="1920" data-height="1080" data-duration="10" data-fps="30">\n${body}\n</main></body></html>\n`;
const shot = `<video id="shot" src="shot.mp4" muted style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain" data-start="0" data-duration="10" data-track-index="0"></video>`;
const music = `<audio id="music" src="music.wav" data-start="0" data-duration="10" data-track-index="2"></audio>`;

const parse = (html: string) =>
  parseComposition(html, emptyTimelineSettings(), { scope: "document" });
const clip = (html: string, id: string) =>
  parse(html).timeline.clips.find((each) => each.id === id)!;

function edit(html: string, commands: CommandInput[]) {
  const parsed = parse(html);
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
      parseComposition(output, settingsOf(timeline), { scope: "document" })
        .timeline,
    ),
  ).toEqual(timelineContent(timeline));
  return output;
}

const look: Grade = {
  adjust: { temperature: 0.3, exposure: 0.25 },
  curves: {
    master: [
      [0, 0],
      [0.25, 0.2],
      [0.75, 0.82],
      [1, 1],
    ],
  },
  lut: { src: "luts/teal.cube", intensity: 0.7 },
};

test("a grade is written as HyperFrames' data-color-grading, edited field by field, and removed at neutral", () => {
  const graded = edit(page(shot), [
    { type: "setClip", clipId: "shot", grade: look },
  ]);
  expect(clip(graded, "shot").grade).toEqual(look);
  // The attribute is HyperFrames' own format, which its runtime draws.
  const attribute = /data-color-grading="([^"]*)"/.exec(graded)![1]!;
  expect(JSON.parse(attribute.replaceAll("&quot;", '"'))).toEqual(look);

  // Warmer keeps exposure, the curve and the LUT; a reset curve goes.
  const warmer = edit(graded, [
    {
      type: "setClip",
      clipId: "shot",
      grade: { adjust: { temperature: 0.5 }, curves: { master: null } },
    },
  ]);
  expect(clip(warmer, "shot").grade).toEqual({
    adjust: { temperature: 0.5, exposure: 0.25 },
    lut: look.lut,
  } satisfies Grade);
  // Back to neutral is ungraded, so the source carries no attribute at all.
  const neutral = edit(warmer, [
    {
      type: "setClip",
      clipId: "shot",
      grade: { adjust: { temperature: 0, exposure: 0 }, lut: null },
    },
  ]);
  expect(neutral).not.toContain("data-color-grading");
  expect(clip(neutral, "shot").grade).toBeNull();
});

test("a region-free adjustment layer keeps a grade without changing its source shots", () => {
  const graded = edit(page(shot), [
    { type: "setTrack", index: 1, kind: "video" },
    {
      type: "insert",
      at: 30,
      track: 1,
      clip: { kind: "adjustment", id: "look", duration: 90 },
    },
    { type: "setClip", clipId: "look", grade: look },
  ]);
  expect(clip(graded, "look")).toMatchObject({
    adjustment: true,
    grade: look,
    region: null,
    start: 30,
    duration: 90,
  });
  expect(clip(graded, "shot").grade).toBeNull();
  const cleared = edit(graded, [
    { type: "setClip", clipId: "look", grade: null },
  ]);
  expect(clip(cleared, "look")).toMatchObject({
    adjustment: true,
    grade: null,
    region: null,
  });
});

const adjustedShot = () =>
  edit(page(shot), [
    { type: "setTrack", index: 1, kind: "video" },
    {
      type: "insert",
      at: 60,
      track: 1,
      clip: { kind: "adjustment", id: "look", duration: 30 },
    },
    { type: "setClip", clipId: "look", grade: look },
  ]);

test("a grade on an adjustment layer follows its span on either export path", () => {
  const html = adjustedShot();
  const plan = planDirectExport(html, { num: 30, den: 1 }, null);
  if ("reason" in plan) throw new Error(plan.reason);
  expect(
    plan.segments.map(({ kind, start, end }) => [kind, start, end]),
  ).toEqual([
    ["source", 0, 60],
    ["source", 60, 90],
    ["source", 90, 300],
  ]);
  expect(plan.segments[1]).toMatchObject({ adjustments: [look] });
  const title =
    '<div id="title" data-start="2" data-duration="1" data-track-index="0">Title</div>';
  const mixed = planDirectExport(
    html.replace("</main>", title + "</main>"),
    { num: 30, den: 1 },
    null,
  );
  if ("reason" in mixed) throw new Error(mixed.reason);
  expect(
    mixed.segments.map(({ kind, start, end }) => [kind, start, end]),
  ).toEqual([
    ["source", 0, 60],
    ["capture", 60, 90],
    ["source", 90, 300],
  ]);
  const neutral = edit(html, [
    { type: "setClip", clipId: "look", grade: null },
  ]);
  const plain = planDirectExport(neutral, { num: 30, den: 1 }, null);
  if ("reason" in plain) throw new Error(plain.reason);
  expect(
    plain.segments.map(({ kind, start, end }) => [kind, start, end]),
  ).toEqual([["source", 0, 300]]);
});

test("an adjustment below a fully covering clip leaves that clip ungraded", () => {
  const html = adjustedShot().replace(
    shot,
    shot.replace('data-track-index="0"', 'data-track-index="2"'),
  );
  expect(html).toContain('data-track-index="2"');
  const plan = planDirectExport(html, { num: 30, den: 1 }, null);
  if ("reason" in plan) throw new Error(plan.reason);
  expect(
    plan.segments.every(
      (segment) =>
        segment.kind === "source" &&
        segment.src === "shot.mp4" &&
        !segment.adjustments?.length,
    ),
  ).toBe(true);
});

test.each([
  [
    "inline style",
    (html: string) =>
      html.replace('id="look"', 'id="look" style="opacity:0.5"'),
  ],
  [
    "region",
    (html: string) =>
      edit(html, [
        { type: "setClip", clipId: "look", region: { effect: "blur" } },
      ]),
  ],
] as const)("a graded adjustment with %s uses browser capture", (_, author) => {
  const plan = planDirectExport(
    author(adjustedShot()),
    { num: 30, den: 1 },
    null,
  );
  if ("reason" in plan) throw new Error(plan.reason);
  expect(
    plan.segments.map(({ kind, start, end }) => [kind, start, end]),
  ).toEqual([
    ["source", 0, 60],
    ["capture", 60, 90],
    ["source", 90, 300],
  ]);
});

test("a razor cut and a freeze frame keep the grade", () => {
  const graded = edit(page(shot), [
    { type: "setClip", clipId: "shot", grade: { adjust: { saturation: -1 } } },
  ]);
  const cut = edit(graded, [{ type: "split", at: 120 }]);
  const grades = parse(cut).timeline.clips.map((each) => each.grade);
  expect(grades).toEqual([
    { adjust: { saturation: -1 } },
    { adjust: { saturation: -1 } },
  ]);
  // The still is the source's frame, so it carries the grade the clip showed.
  const frozen = applyAll(
    parse(graded).timeline,
    [
      CommandSchema.parse({
        type: "freeze",
        clipId: "shot",
        at: 60,
        id: "still",
      }),
    ],
    { onCreate: () => {}, newId: countingIds },
  );
  expect(frozen.clips.find((each) => each.id === "still")?.grade).toEqual({
    adjust: { saturation: -1 },
  });
});

test("grades are refused on sound, out of range, and on authored grades Cutroom cannot edit", () => {
  const html = page(`${shot}\n${music}`);
  expect(() =>
    edit(html, [
      { type: "setClip", clipId: "music", grade: { adjust: { tint: 0.2 } } },
    ]),
  ).toThrow("has no colour grade");
  expect(() =>
    CommandSchema.parse({
      type: "setClip",
      clipId: "shot",
      grade: { adjust: { exposure: 3 } },
    }),
  ).toThrow();
  // HyperFrames' contract refuses a curve with two points at one input.
  expect(() =>
    edit(html, [
      {
        type: "setClip",
        clipId: "shot",
        grade: {
          curves: {
            red: [
              [0.5, 0.2],
              [0.5, 0.8],
            ],
          },
        },
      },
    ]),
  ).toThrow("duplicate input");
  // A LUT is a project file, never a URL.
  for (const src of ["https://example.com/a.cube", "../a.cube", "/a.cube"])
    expect(() =>
      CommandSchema.parse({
        type: "setClip",
        clipId: "shot",
        grade: { lut: { src } },
      }),
    ).toThrow();

  const authored = page(
    shot.replace(
      "<video",
      `<video data-color-grading='{"adjust":{"exposure":"$light"}}'`,
    ),
  );
  const read = clip(authored, "shot");
  expect(read.grade).toBeNull();
  expect(read.sourceRestrictions?.grade).toContain("Edit it in the source");
  expect(() =>
    edit(authored, [
      { type: "setClip", clipId: "shot", grade: { adjust: { tint: 0.2 } } },
    ]),
  ).toThrow("Edit it in the source");
  expect(readGrade("{nope")).toEqual({
    restriction:
      "Its data-color-grading is not JSON. Repair it in the source first.",
  });
});

const authoredShot = (attribute: string) =>
  page(shot.replace("<video", `<video data-color-grading='${attribute}'`));

test("a vignette edits and resets independently of grain and preset defaults", () => {
  const original = authoredShot(
    JSON.stringify({
      preset: "vintage-wash",
      details: { grain: 0.1256789, vignetteFeather: 0.25 },
    }),
  );
  const changed = edit(original, [
    {
      type: "setClip",
      clipId: "shot",
      grade: { details: { vignette: 0.9, vignetteRoundness: -0.4 } },
    },
    {
      type: "setClip",
      clipId: "shot",
      grade: { details: { vignetteMidpoint: 0.7 } },
    },
  ]);
  expect(clip(changed, "shot").grade?.details).toEqual({
    vignette: 0.9,
    vignetteRoundness: -0.4,
    vignetteMidpoint: 0.7,
    vignetteFeather: 0.25,
  });
  const reset = edit(changed, [
    { type: "setClip", clipId: "shot", grade: null },
  ]);
  const value = parse(reset).elements.get("shot")!.attrs["data-color-grading"]!;
  expect(JSON.parse(value).details).toMatchObject({
    grain: 0.1256789,
    vignette: 0,
    vignetteFeather: 0.65,
  });
  expect(clip(reset, "shot").grade).toBeNull();
});

test("a final vignette uses the direct mask, but not before another grade or a crop", () => {
  const fps = { num: 30, den: 1 };
  const details = { vignette: 0.6, vignetteRoundness: 1 };
  const graded = edit(page(shot), [
    { type: "setClip", clipId: "shot", grade: { details, intensity: 0 } },
  ]);
  expect(planDirectExport(graded, fps, null)).toMatchObject({
    segments: [{ kind: "source", vignette: details }],
  });
  expect(planPreviewPipeline(graded, fps)).toMatchObject({
    drawable: { shot: "contain" },
  });
  expect(
    planDirectExport(
      graded.replace("object-fit:contain", "object-fit:fill"),
      fps,
      null,
      undefined,
      undefined,
      undefined,
      new Map([["shot.mp4", { width: 480, height: 360 }]]),
    ),
  ).toMatchObject({ captures: [{ kind: "capture", start: 0, end: 300 }] });
  const whole = edit(page(shot), [{ type: "setLook", grade: { details } }]);
  expect(planDirectExport(whole, fps, null)).toMatchObject({
    segments: [{ kind: "source", vignette: details }],
  });
  const above = edit(graded, [
    { type: "setLook", grade: { adjust: { contrast: 0.2 } } },
  ]);
  for (const html of [
    above,
    graded.replace(
      "object-fit:contain",
      "object-fit:contain;clip-path:inset(10px 0px 0px 0px)",
    ),
  ])
    expect(planDirectExport(html, fps, null)).toMatchObject({
      captures: [{ kind: "capture", start: 0, end: 300 }],
    });
});

test("a whole-video look with grain stays in HyperFrames rather than silently losing its grade", () => {
  const html = page(
    `${shot}<div id="film" class="clip" data-cutroom-look data-cutroom-adjustment data-start="0" data-duration="10" data-track-index="1" data-color-grading='{"details":{"grain":0.7}}'></div>`,
  );
  expect(planPreviewPipeline(html, { num: 30, den: 1 })).toMatchObject({
    reason: "The grade on film needs HyperFrames",
  });
  expect(() =>
    edit(html, [{ type: "setLook", grade: { details: { vignette: 0.5 } } }]),
  ).toThrow("Edit it in the source");
});

test("editing, splitting and resetting a full grade keep the clip's effects and LUT", () => {
  const original = {
    ...JSON.parse(
      serializeHfColorGrading({
        effects: HF_COLOR_GRADING_EFFECT_APPLY_DEFAULTS.scanlines,
        details: { grain: 0.1256789 },
        lut: look.lut,
      }),
    ),
    future: { mode: "soft" },
  };
  const edited = edit(authoredShot(JSON.stringify(original)), [
    { type: "setClip", clipId: "shot", grade: { adjust: { exposure: 0.5 } } },
    { type: "split", at: 120 },
  ]);
  const {
    timeline: { clips: halves },
    elements,
  } = parse(edited);
  expect(halves).toHaveLength(2);
  for (const half of halves) {
    expect(half.grade).toEqual({ adjust: { exposure: 0.5 }, lut: look.lut });
    expect(
      JSON.parse(elements.get(half.id)!.attrs["data-color-grading"]!),
    ).toMatchObject({
      effects: original.effects,
      details: original.details,
      future: original.future,
      lut: look.lut,
    });
  }
  const reset = edit(edited, [
    { type: "setClip", clipId: "shot", grade: null },
  ]);
  const value = parse(reset).elements.get("shot")!.attrs["data-color-grading"]!;
  expect(normalizeHfColorGrading(value)).toEqual(
    normalizeHfColorGrading(original),
  );
  expect(JSON.parse(value).future).toEqual(original.future);
  expect(planDirectExport(reset, { num: 30, den: 1 }, null)).toMatchObject({
    reason: "shot has a grade Cutroom cannot bake",
  });
});

test("a source-only LUT allows a pasted correction but cannot be overwritten", () => {
  const lut = { src: "$look", intensity: 0.7234567 };
  const html = authoredShot(JSON.stringify({ lut }));
  const target = clip(html, "shot");
  const saved = edit(html, [
    { type: "setClip", clipId: "shot", grade: null },
    { type: "setClip", clipId: "shot", grade: gradeForPaste(target, look) },
  ]);
  expect(clip(saved, "shot").grade?.adjust).toEqual(look.adjust);
  const value = parse(saved).elements.get("shot")!.attrs["data-color-grading"]!;
  expect(JSON.parse(value).lut).toEqual(lut);
  expect(() =>
    edit(saved, [{ type: "setClip", clipId: "shot", grade: { lut: null } }]),
  ).toThrow("Edit this LUT in the source.");
});

test("preset defaults are visible and a zero override stays zero after reopening", () => {
  const html = authoredShot(
    '{"preset":"warm-daylight","adjust":{"contrast":0},"colorSpace":"display-p3"}',
  );
  expect(clip(html, "shot").grade?.adjust).toMatchObject({
    exposure: 0.06,
    temperature: 0.18,
  });
  const saved = edit(html, [
    { type: "setClip", clipId: "shot", grade: { adjust: { exposure: 0 } } },
  ]);
  const value = parse(saved).elements.get("shot")!.attrs["data-color-grading"]!;
  expect(JSON.parse(value)).toMatchObject({
    preset: "warm-daylight",
    colorSpace: "display-p3",
  });
  expect(normalizeHfColorGrading(value)?.adjust).toMatchObject({
    exposure: 0,
    contrast: 0,
    temperature: 0.18,
  });
});

test("a full exposure-only record stays on the direct path", () => {
  const html = authoredShot(
    serializeHfColorGrading({ adjust: { exposure: 0.25 } }),
  );
  const saved = edit(html, [
    { type: "setClip", clipId: "shot", grade: { adjust: { exposure: 0.5 } } },
  ]);
  expect(planDirectExport(saved, { num: 30, den: 1 }, null)).toMatchObject({
    segments: [{ kind: "source", grade: { adjust: { exposure: 0.5 } } }],
  });
});

test("the direct export draws a graded clip from its source with the grade; the footage pipeline can draw it", () => {
  const graded = edit(page(shot), [
    { type: "setClip", clipId: "shot", grade: look },
  ]);
  const plan = planDirectExport(graded, { num: 30, den: 1 }, null);
  expect(plan).toMatchObject({
    segments: [{ kind: "source", src: "shot.mp4", grade: look }],
  });
  expect(planPreviewPipeline(graded, { num: 30, den: 1 })).toMatchObject({
    drawable: { shot: "contain" },
  });
  // A grade with a stage no LUT holds goes to frame capture.
  const grained = page(
    shot.replace(
      "<video",
      `<video data-color-grading='{"details":{"grain":0.3}}'`,
    ),
  );
  expect(planDirectExport(grained, { num: 30, den: 1 }, null)).toEqual({
    reason: "shot has a grade Cutroom cannot bake",
    captures: [
      {
        kind: "capture",
        start: 0,
        end: 300,
        reason: "shot has a grade Cutroom cannot bake",
      },
    ],
  });
  expect(planPreviewPipeline(grained, { num: 30, den: 1 })).toEqual({
    reason: "no video clips passed the footage classifier",
    hyperframes: { shot: "shot has a grade Cutroom cannot bake" },
  });
});

const cube = (size: number, row = "0 0.5 1") =>
  `LUT_3D_SIZE ${size}\n${Array.from({ length: size ** 3 }, () => row).join("\n")}\n`;
const bytes = (text: string) => new TextEncoder().encode(text);

test(".cube files are read strictly, and saved in one canonical form", async () => {
  expect(readCube(bytes(cube(2))).size).toBe(2);
  const refusals: [string | Uint8Array, string][] = [
    [cube(66), "LUT_3D_SIZE 66 exceeds max 65"],
    [cube(2, "0 NaN 1"), "line 2"],
    [cube(2, "0 0.5 9"), "beyond ±4"],
    [`LUT_1D_SIZE 4\n0 0 0\n`, "1D cube LUTs"],
    [cube(2).replace(/\n0 0.5 1\n$/, "\n"), "Expected 8 LUT rows"],
    [new Uint8Array([0xff, 0xfe, 0x00]), "not text"],
  ];
  for (const [input, message] of refusals)
    expect(() =>
      readCube(typeof input === "string" ? bytes(input) : input),
    ).toThrow(message);
  // A bad value is named by its line, never echoed back.
  expect(() => readCube(bytes(cube(2, "0 secret 1")))).toThrow(
    /^That \.cube file cannot be read \(line 2\): Invalid number a value\.$/,
  );

  const root = await mkdtemp(join(tmpdir(), "cutroom-luts-"));
  try {
    const first = await saveLut(
      { path: root },
      "Teal & Orange.cube",
      readCube(bytes(`# comment\nTITLE "x"\n${cube(2)}`)),
    );
    const second = await saveLut(
      { path: root },
      "teal orange",
      readCube(bytes(cube(2))),
    );
    expect(first).toEqual({
      path: "luts/teal-orange.cube",
      title: "Teal Orange",
      size: 2,
    });
    expect(second.path).toBe("luts/teal-orange-2.cube");
    const saved = await readFile(join(root, first.path), "utf8");
    expect(saved.split("\n").slice(0, 5)).toEqual([
      'TITLE "Teal Orange"',
      "LUT_3D_SIZE 2",
      "DOMAIN_MIN 0.000000 0.000000 0.000000",
      "DOMAIN_MAX 1.000000 1.000000 1.000000",
      "0.000000 0.500000 1.000000",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an imported LUT is recorded as your import, which Undo leaves in the project", async () => {
  const fixture = await projectFixture();
  try {
    fixture.app.route(
      "/api/cutroom",
      createGradeRoutes(fixture.store, fixture.review),
    );
    const project = await fixture.store.create({ name: "Look" });
    const outside = join(fixture.directory, "Film Look.cube");
    await Bun.write(outside, cube(2));
    const form = new FormData();
    form.set("file", new File([cube(2)], "Warm Film.cube"));
    const uploaded = await fixture.app.request(
      `/api/cutroom/projects/${project.id}/luts`,
      { method: "POST", body: form },
    );
    expect(uploaded.status).toBe(200);
    const named = await fixture.request(
      `/projects/${project.id}/luts`,
      "POST",
      {
        path: outside,
      },
    );
    expect(named.status).toBe(200);
    await (await fixture.store.history(project)).checkpoint();

    const history = z
      .object({
        entries: z.array(
          z.object({
            who: z.object({ kind: z.string() }),
            category: z.string().optional(),
            files: z.array(z.object({ path: z.string() })),
          }),
        ),
        canUndo: z.boolean(),
      })
      .parse(
        await (await fixture.request(`/projects/${project.id}/history`)).json(),
      );
    const luts = history.entries.filter(({ files }) =>
      files.some(({ path }) => path.startsWith("luts/")),
    );
    expect(luts).toEqual([
      {
        who: { kind: "person" },
        category: "import",
        files: [expect.objectContaining({ path: "luts/warm-film.cube" })],
      },
      {
        who: { kind: "person" },
        category: "import",
        files: [expect.objectContaining({ path: "luts/film-look.cube" })],
      },
    ]);
    expect(history.canUndo).toBe(false);
  } finally {
    await fixture.close();
  }
});

test("a baked grade saved as a LUT bakes back to the same cube", () => {
  const grade = {
    adjust: {
      exposure: 0.3,
      contrast: 0.2,
      temperature: 0.4,
      saturation: 0.25,
    },
    wheels: { shadows: { hue: 190, amount: 0.4 } },
    curves: {
      master: [
        [0, 0.05],
        [0.5, 0.55],
        [1, 0.95],
      ] as [number, number][],
    },
  };
  const baked = bakeHfColorGradingCube(grade, { size: 33 });
  const again = bakeHfColorGradingCube(
    { lut: { src: "luts/grade.cube" } },
    { size: 33, lut: readCube(bytes(baked)) },
  );
  const values = (text: string) =>
    text
      .split("\n")
      .filter((line) => /^[\d.]+ [\d.]+ [\d.]+$/.test(line))
      .flatMap((line) => line.split(" ").map(Number));
  const [a, b] = [values(baked), values(again)];
  expect(a.length).toBe(33 ** 3 * 3);
  // The runtime holds a LUT at 8 bits, so each point moves by half a level at most, plus the
  // file's six decimals.
  const error = Math.max(
    ...a.map((value, index) => Math.abs(value - b[index]!)),
  );
  expect(error * 255).toBeLessThanOrEqual(0.501);
  // And the grade is far from neutral, so the check means something.
  const neutral = values(bakeHfColorGradingCube({}, { size: 33 }));
  expect(
    Math.max(...a.map((value, index) => Math.abs(value - neutral[index]!))),
  ).toBeGreaterThan(0.1);
});

test("folded LUTs draw what the LUTs draw one after another, between their points too", () => {
  // Linear maps, which trilinear lookup reproduces exactly. The first swaps channels and lands
  // between the second's points, so a wrong axis order or corner weight changes the result.
  const cube = (map: (r: number, g: number, b: number) => number[]) => {
    const size = 3;
    const data: number[] = [];
    for (let b = 0; b < size; b++)
      for (let g = 0; g < size; g++)
        for (let r = 0; r < size; r++) data.push(...map(r / 2, g / 2, b / 2));
    return {
      title: null,
      size,
      data: Float32Array.from(data),
      domainMin: [0, 0, 0] as [number, number, number],
      domainMax: [1, 1, 1] as [number, number, number],
    };
  };
  const folded = composeCubes([
    cube((r, g, b) => [b, 0.25 + r / 2, g]),
    cube((r, g, b) => [g, b, 1 - r]),
  ]);
  const expected = cube((r, g, b) => [0.25 + r / 2, g, 1 - b]);
  expect(Array.from(folded.data, (value) => value.toFixed(6))).toEqual(
    Array.from(expected.data, (value) => value.toFixed(6)),
  );
});

test.skipIf(!Bun.which("ffmpeg"))(
  "an export's cubes round through FFmpeg's lut3d, keep black and white, and read back as baked",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-baked-"));
    try {
      const cube = (corner: (index: number) => number[]) => ({
        title: null,
        size: 2,
        data: Float32Array.from(
          Array.from({ length: 8 }, (_, index) => corner(index)).flat(),
        ),
        domainMin: [0, 0, 0] as [number, number, number],
        domainMax: [1, 1, 1] as [number, number, number],
      });
      // Every colour maps to one between levels. lut3d truncates, so as baked it would draw
      // (100, 50, 0); an FFmpeg that rounded by itself would draw 51 for green once raised.
      const between = cube(() => [100.7 / 255, 50.3 / 255, 0.6 / 255]);
      const identity = cube((index) => [
        index & 1,
        (index >> 1) & 1,
        index >> 2,
      ]);
      const ramp = Uint8Array.from(
        Array.from({ length: 256 }, (_, level) => [
          level,
          level,
          255 - level,
        ]).flat(),
      );
      await Bun.write(join(root, "ramp.rgb"), ramp);
      const draw = async (lut: ReturnType<typeof cube>, name: string) => {
        const path = join(root, `${name}.cube`);
        await writeBakedGrade(path, writeCube(lut, name));
        const ffmpeg = Bun.spawn(
          [
            "ffmpeg",
            ...["-v", "error", "-f", "rawvideo", "-pix_fmt", "rgb24"],
            ...["-s", "256x1", "-i", join(root, "ramp.rgb")],
            "-vf",
            `format=gbrp,lut3d=file=${path}:interp=trilinear,format=rgb24`,
            ...["-f", "rawvideo", "-"],
          ],
          { stdout: "pipe" },
        );
        const drawn = new Uint8Array(
          await new Response(ffmpeg.stdout).arrayBuffer(),
        );
        expect(await ffmpeg.exited).toBe(0);
        // A fold reads the cube back as it was baked, not raised twice.
        const read = await readBakedGrade(path);
        expect(Array.from(read.data, (value) => value.toFixed(6))).toEqual(
          Array.from(lut.data, (value) => value.toFixed(6)),
        );
        return drawn;
      };
      expect([...(await draw(between, "between")).subarray(0, 3)]).toEqual([
        101, 50, 1,
      ]);
      expect([...(await draw(identity, "identity"))]).toEqual([...ramp]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("history and approvals name a grade edit in plain words", () => {
  const { timeline } = parse(page(shot));
  const label = (grade: unknown) =>
    editLabel(
      [CommandSchema.parse({ type: "setClip", clipId: "shot", grade })],
      timeline,
      "Edit",
    );
  expect(
    label({ adjust: { temperature: 0.3 }, lut: { src: "luts/teal.cube" } }),
  ).toBe("Set temperature to 0.3; Set look LUT to teal.cube");
  expect(label(null)).toBe("Removed grade");
});

test("basic colour history uses Inspector units without changing command labels", () => {
  const commands = (adjust: Grade["adjust"]) => [
    CommandSchema.parse({
      type: "setClip",
      clipId: "shot",
      grade: { adjust },
    }),
  ];
  const history = (adjust: Grade["adjust"]) =>
    editLabel(commands(adjust), undefined, "", "history");
  expect(history({ saturation: -1 })).toBe("Set saturation to 0");
  expect(history({ saturation: 0.5 })).toBe("Set saturation to 150");
  expect(history({ saturation: 0 })).toBe("Reset saturation");
  expect(history({ contrast: 0.25 })).toBe("Set contrast to 25");
  expect(history({ temperature: -0.29 })).toBe("Set temperature to -29");
  expect(history({ exposure: 0.75 })).toBe("Set exposure to 0.75");
  expect(history({ exposure: 0.125 })).toBe("Set exposure to 0.125");
  expect(editLabel(commands({ saturation: -1 }), undefined, "")).toBe(
    "Set saturation to -1",
  );
});

test("a preset sets every basic correction and keeps the other stages", () => {
  const graded = edit(page(shot), [
    { type: "setClip", clipId: "shot", grade: look },
  ]);
  const warm = edit(graded, [
    {
      type: "setClip",
      clipId: "shot",
      grade: { preset: "warm-daylight", adjust: { saturation: 0.2 } },
    },
  ]);
  expect(clip(warm, "shot").grade).toEqual({
    adjust: {
      exposure: 0.06,
      contrast: 0.07,
      highlights: -0.06,
      shadows: 0.08,
      temperature: 0.18,
      saturation: 0.2,
    },
    curves: look.curves,
    lut: look.lut,
  } satisfies Grade);
  const neutral = edit(warm, [
    {
      type: "setClip",
      clipId: "shot",
      grade: { preset: "neutral", curves: { master: null }, lut: null },
    },
  ]);
  expect(neutral).not.toContain("data-color-grading");
});

test("presets with grain, vignette or effects are not offered", () => {
  const preset = (id: string) =>
    CommandSchema.safeParse({
      type: "setClip",
      clipId: "shot",
      grade: { preset: id },
    }).success;
  expect(preset("mono-clean")).toBe(true);
  expect(preset("vintage-wash")).toBe(false);
  expect(preset("vhs-playback")).toBe(false);
  const { timeline } = parse(page(shot));
  expect(
    editLabel(
      [
        CommandSchema.parse({
          type: "setClip",
          clipId: "shot",
          grade: { preset: "mono-clean" },
        }),
      ],
      timeline,
      "Edit",
    ),
  ).toBe("Apply Mono Clean preset");
});
