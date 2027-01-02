import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { applyAll, canonicalTimeline } from "../src/shared/timeline/apply";
import type { ClipOrigin } from "../src/shared/timeline/apply";
import {
  CommandSchema,
  emptyTimelineSettings,
} from "../src/shared/timeline/schema";
import type { CommandInput } from "../src/shared/timeline/schema";
import {
  parseComposition,
  patchComposition,
  trackStackingStyle,
} from "../src/server/timeline/composition";
import type { HostedComposition } from "../src/server/timeline/composition";
import { titleAttributes, titleStyle } from "../src/server/timeline/titles";
import { transitionStyle } from "../src/server/timeline/transitions";
import { DEFAULT_HEAD } from "../src/shared/timeline/scene";
import { defaultTitle } from "../src/shared/timeline/title";
import { planPreviewPipeline } from "../src/server/hyperframes/pipelinePlan";
import { DirectPlanSchema } from "../src/server/hyperframes/directSchema";
import {
  LIBRARY_SCRIPTS,
  planDirectExport,
} from "../src/server/hyperframes/directPlan";
import { z } from "zod";
import { ProjectSchema } from "../src/shared/project";
import { countingIds } from "./clip-ids";
import { projectFixture } from "./project-fixture";

const fps = { num: 30, den: 1 };

function edit(
  html: string,
  commands: CommandInput[],
  hosted?: ReadonlyMap<string, HostedComposition>,
) {
  const parsed = parseComposition(html, emptyTimelineSettings());
  const origins = new Map<string, ClipOrigin>();
  const timeline = canonicalTimeline(
    applyAll(
      parsed.timeline,
      commands.map((command) => CommandSchema.parse(command)),
      {
        onCreate: (id, origin) => origins.set(id, origin),
        newId: countingIds,
      },
    ),
  );
  return patchComposition(parsed, timeline, origins, undefined, hosted);
}

test("Cutroom's own cuts and b-roll export from the source, and a managed title is captured separately", async () => {
  const fixture = await projectFixture();
  try {
    const project = ProjectSchema.parse(
      await (
        await fixture.request("/projects", "POST", {
          name: "Direct",
          width: 1920,
          height: 1080,
        })
      ).json(),
    );
    const page = await readFile(join(project.path, "index.html"), "utf8");
    // A new project's empty page, two linked cuts (V1 and A1), b-roll over the first, a title
    // over the second and a gain on A1.
    const html = edit(page, [
      {
        type: "insert",
        track: 0,
        at: 0,
        clip: { kind: "video", src: "a.mp4", duration: 60, mediaStart: 2 },
      },
      {
        type: "insert",
        track: 0,
        at: 60,
        clip: { kind: "video", src: "b.mp4", duration: 60, mediaStart: 0.5 },
      },
      {
        type: "insert",
        track: 2,
        at: 20,
        clip: {
          kind: "video",
          src: "broll.mp4",
          duration: 20,
          mediaStart: 4,
          muted: true,
        },
      },
      {
        type: "insert",
        track: 3,
        at: 90,
        clip: { kind: "title", text: "Name", duration: 30 },
      },
      { type: "setTrack", index: 1, volume: 0.5 },
    ]);
    expect(planDirectExport(html, fps, null, LIBRARY_SCRIPTS)).toEqual({
      width: 1920,
      height: 1080,
      durationFrames: 120,
      frames: { start: 0, end: 120 },
      segments: [
        { kind: "source", start: 0, end: 20, src: "a.mp4", mediaStart: 2 },
        { kind: "source", start: 20, end: 40, src: "broll.mp4", mediaStart: 4 },
        {
          kind: "source",
          start: 40,
          end: 60,
          src: "a.mp4",
          mediaStart: 2,
          clipStart: 0,
        },
        { kind: "source", start: 60, end: 90, src: "b.mp4", mediaStart: 0.5 },
        {
          kind: "source",
          start: 90,
          end: 120,
          src: "b.mp4",
          mediaStart: 0.5,
          clipStart: 60,
          overlays: [expect.any(String)],
        },
      ],
    });
    for (const css of [
      "[data-cutroom-title] { mix-blend-mode: difference }",
      "[data-cutroom-title] { backdrop-filter: blur(8px) }",
      ".stage:has([data-cutroom-title]) { z-index: 3 }",
    ]) {
      const planned = planDirectExport(
        html.replace("</head>", `<style>${css}</style></head>`),
        fps,
        { start: 96, end: 110 },
        LIBRARY_SCRIPTS,
      );
      expect(planned).toMatchObject({
        captures: [{ start: 96, end: 110, reason: expect.any(String) }],
      });
    }
    // Titles in chosen fonts keep their layers, until someone edits the sheet that sets the fonts.
    const chosen = edit(
      html,
      ["Oswald", "Instrument Sans"].map((font, index) => ({
        type: "insert",
        track: 3,
        at: index * 30,
        clip: { kind: "title", text: font, duration: 30, title: { font } },
      })),
    );
    const fontPlan = (page: string) =>
      planDirectExport(page, fps, { start: 0, end: 60 }, LIBRARY_SCRIPTS);
    const layered = fontPlan(chosen);
    expect(layered).toMatchObject({
      segments: expect.arrayContaining([
        expect.objectContaining({ overlays: [expect.any(String)] }),
      ]),
    });
    expect(layered).not.toHaveProperty("captures");
    expect(
      fontPlan(
        chosen.replace(
          'font-family:"Oswald",sans-serif',
          'font-family:"Fraunces",sans-serif;opacity:.5',
        ),
      ),
    ).toMatchObject({
      captures: [
        { start: 0, end: 30 },
        { start: 30, end: 60 },
      ],
    });
    // Captured alone over transparency, an overlay could not blend with the footage.
    expect(
      planDirectExport(
        html.replace(
          "data-cutroom-title=",
          'style="mix-blend-mode:difference" data-cutroom-title=',
        ),
        fps,
        { start: 96, end: 110 },
        LIBRARY_SCRIPTS,
      ),
    ).toMatchObject({
      captures: [
        {
          start: 96,
          end: 110,
          reason: expect.stringContaining("blends with the picture beneath it"),
        },
      ],
    });
    // A scene draws on its own layer too, unless its styles blend with the footage beneath it.
    const scene =
      '<div id="scene" data-composition-src="compositions/scene.html" data-start="0" data-duration="1" data-track-index="3"></div>';
    const withScene = (scenes: [string, string][]) =>
      planDirectExport(
        html.replace("</main>", `${scene}</main>`),
        fps,
        { start: 0, end: 20 },
        LIBRARY_SCRIPTS,
        new Map(scenes),
      );
    expect(withScene([])).toMatchObject({
      segments: [{ kind: "source", src: "a.mp4", overlays: ["scene"] }],
    });
    expect(
      withScene([["scene", "it blends with the picture beneath it"]]),
    ).toMatchObject({
      captures: [
        {
          start: 0,
          end: 20,
          reason:
            '"scene" needs the whole frame because it blends with the picture beneath it',
        },
      ],
    });
  } finally {
    await fixture.close();
  }
});

test("a Script cut exports from its sources, linked or not, and an older project's empty Script marker draws nothing", async () => {
  for (const linked of [false, true]) {
    const fixture = await projectFixture();
    try {
      const project = ProjectSchema.parse(
        await (
          await fixture.request("/projects", "POST", {
            name: "Script",
            width: 1920,
            height: 1080,
          })
        ).json(),
      );
      const path = join(project.path, "index.html");
      const unlinked: CommandInput[] = linked
        ? []
        : [
            { type: "unlink", clipIds: ["talk"] },
            { type: "remove", clipIds: ["talk-audio"] },
          ];
      // A ten-second talking head, on its own or linked to its sound, which Script cuts together.
      await writeFile(
        path,
        edit(await readFile(path, "utf8"), [
          {
            type: "insert",
            track: 0,
            at: 0,
            clip: { kind: "video", id: "talk", src: "talk.mp4", duration: 300 },
          },
          ...unlinked,
        ]),
      );
      await writeFile(join(project.path, "talk.mp4"), "footage");
      const imported = await fixture.request(
        `/projects/${project.id}/transcripts/import`,
        "POST",
        {
          mediaPath: "talk.mp4",
          words: Array.from({ length: 10 }, (_, index) => ({
            id: `w${index}`,
            text: "word",
            start: index,
            end: index + 1,
          })),
        },
      );
      expect(imported.status).toBe(201);
      const { id } = z.object({ id: z.string() }).parse(await imported.json());
      expect(
        (
          await fixture.request(
            `/projects/${project.id}/transcripts/${id}/cuts`,
            "POST",
            { wordIds: ["w2", "w3", "w6"], action: "cut" },
          )
        ).status,
      ).toBe(200);
      // Projects Script cut before it cut through the timeline keep an empty marker of where the take was.
      const html = (await readFile(path, "utf8")).replace(
        "</main>",
        '<template data-cutroom-anchor="old"></template></main>',
      );
      const plan = planDirectExport(html, fps, null, LIBRARY_SCRIPTS);
      expect(plan).not.toHaveProperty("reason");
      expect(plan).not.toHaveProperty("captures");
      if ("reason" in plan) return;
      expect(plan.durationFrames).toBe(210);
      expect(
        plan.segments.map(({ kind, start, end }) => [kind, start, end]),
      ).toEqual([
        ["source", 0, 60],
        ["source", 60, 120],
        ["source", 120, 210],
      ]);
      // A template with something in it is not Script's empty marker.
      expect(
        planDirectExport(
          html.replace(
            /(<template [^>]*data-cutroom-anchor=[^>]*>)/,
            '$1<video src="talk.mp4" data-start="0" data-duration="1"></video>',
          ),
          fps,
          null,
          LIBRARY_SCRIPTS,
        ),
      ).toHaveProperty("reason");
    } finally {
      await fixture.close();
    }
  }
});

test("a title over graded footage or b-roll keeps every frame on the source, switching at the title's edges", () => {
  const footage = (id: string, from: number, to: number, track: number) =>
    `<video id="${id}" src="${id}.mp4" muted data-start="${from / 30}" data-duration="${(to - from) / 30}" data-media-start="0" data-track-index="${track}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover"></video>`;
  const title = titleAttributes(defaultTitle(fps), fps)
    .map(([name, value]) => (value === null ? "" : ` ${name}="${value}"`))
    .join("");
  // Graded talking head on V1 for 3 s, b-roll on V2 from 1 s to 2 s, a title on V3 from 0.5 s to 2.5 s.
  const html = `<!doctype html><html><head>${trackStackingStyle("main", [0, 1, 2])}${titleStyle([])}</head><body><main id="main" data-composition-id="main" data-width="640" data-height="360" data-duration="3">${footage("talk", 0, 90, 0).replace("<video", `<video data-color-grading="{&quot;adjust&quot;:{&quot;contrast&quot;:0.2}}"`)}${footage("broll", 30, 60, 1)}<div id="name" class="clip" data-start="0.5" data-duration="2" data-track-index="2"${title}>Name</div></main></body></html>`;
  const runs = (html: string) => {
    const plan = planDirectExport(html, fps, null);
    if ("reason" in plan) throw new Error(plan.reason);
    return plan.segments.map((run) =>
      run.kind === "source"
        ? [
            run.start,
            run.end,
            run.src,
            run.overlays?.join() ?? null,
            !!run.grade,
          ]
        : [run.start, run.end, run.reason],
    );
  };
  expect(runs(html)).toEqual([
    [0, 15, "talk.mp4", null, true],
    [15, 30, "talk.mp4", "name", true],
    [30, 60, "broll.mp4", "name", false],
    [60, 75, "talk.mp4", "name", true],
    [75, 90, "talk.mp4", null, true],
  ]);
  // A punched-in b-roll still covers the frame; a faded one shows the footage through it.
  const broll = (style: string) =>
    runs(
      html.replace(
        'object-fit:cover"></video><div',
        `object-fit:cover;${style}"></video><div`,
      ),
    )[2];
  expect(broll("scale:1.2")).toEqual([30, 60, "broll.mp4", "name", false]);
  // The footage shows through a faded cut, and a look over both waits for the blend.
  expect(broll("opacity:0.5")).toEqual([30, 60, "broll.mp4", "name", false]);
});

test("a zoom punches into a full-frame or placed video on the source, and a zoomed title goes to the browser", () => {
  const title = titleAttributes(defaultTitle(fps), fps)
    .map(([name, value]) => (value === null ? "" : ` ${name}="${value}"`))
    .join("");
  // A talking head on V1 for 3 s and a title on V3 from 1 s to 2 s.
  const html = `<!doctype html><html><head>${trackStackingStyle("main", [0, 1, 2])}${titleStyle([])}</head><body><main id="main" data-composition-id="main" data-width="640" data-height="360" data-duration="3"><video id="talk" src="talk.mp4" muted data-start="0" data-duration="3" data-media-start="0" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover"></video><div id="name" class="clip" data-start="1" data-duration="1" data-track-index="2"${title}>Name</div></main></body></html>`;
  const box = { x: 0.1, y: 0.1, width: 0.8, height: 0.8 };
  const runs = (commands: CommandInput[]) => {
    const plan = planDirectExport(edit(html, commands), fps, null);
    if ("reason" in plan) return plan.reason;
    return plan.segments.map((run) =>
      run.kind === "source"
        ? [run.start, run.end, run.overlays?.join() ?? null, !!run.zoom]
        : [run.start, run.end, run.reason],
    );
  };
  const zoom = {
    type: "setClip",
    clipId: "talk",
    region: { effect: "zoom", box },
  } as const;
  // Its own zoom eases in, holds and eases out, under the title too.
  expect(runs([zoom])).toEqual([
    [0, 30, null, true],
    [30, 60, "name", true],
    [60, 90, null, true],
  ]);
  // Moved by the inspector, the picture is placed, and the zoom moves it further.
  expect(
    runs([zoom, { type: "setClip", clipId: "talk", scaleX: 1.1, scaleY: 1.1 }]),
  ).toEqual([
    [0, 30, null, false],
    [30, 60, "name", false],
    [60, 90, null, false],
  ]);
  // A zoom layer above the title magnifies the title as well. The reason names the title, not
  // the talking head's own zoom, which the source path draws.
  const push = {
    type: "insert",
    track: 3,
    at: 0,
    clip: {
      kind: "adjustment",
      id: "push",
      duration: 90,
      region: { effect: "zoom", box },
    },
  } as const;
  for (const commands of [[push], [zoom, push]])
    expect(runs(commands)).toEqual([
      [0, 30, null, true],
      [30, 60, 'The zoom on "name" needs the browser'],
      [60, 90, null, true],
    ]);
});

test("a blur box draws on the pictures beneath it, not under a clip that hides it, and a zoom above it needs the browser", () => {
  const video = (id: string, track: number, start: number) =>
    `<video id="${id}" src="${id}.mp4" muted data-start="${start}" data-duration="${3 - start}" data-media-start="0" data-track-index="${track}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover"></video>`;
  const html = `<!doctype html><html><head>${trackStackingStyle("main", [0, 2])}</head><body><main id="main" data-composition-id="main" data-width="640" data-height="360" data-duration="3">${video("talk", 0, 0)}${video("broll", 2, 1)}</main></body></html>`;
  const layer = (
    track: number,
    effect: "blur" | "zoom",
    [at, duration]: [number, number],
  ): CommandInput => ({
    type: "insert",
    track,
    at,
    clip: {
      kind: "adjustment",
      id: effect,
      label: effect,
      duration,
      region: { effect, box: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 } },
    },
  });
  const plan = planDirectExport(
    edit(html, [layer(1, "blur", [0, 90]), layer(3, "zoom", [15, 60])]),
    fps,
    null,
  );
  if ("reason" in plan) throw new Error(plan.reason);
  expect(
    plan.segments.map((run) => [
      run.start,
      run.end,
      run.kind === "source" ? !!run.finish : run.reason,
    ]),
  ).toEqual([
    [0, 15, true],
    [15, 30, 'Blur on "blur" reads underlying footage'],
    [30, 75, false],
    [75, 90, false],
  ]);
});

test("keyframed crops send only their own clip's frames to the browser, and a keyframed title keeps its layer", () => {
  const title = titleAttributes(defaultTitle(fps), fps)
    .map(([name, value]) => (value === null ? "" : ` ${name}="${value}"`))
    .join("");
  const video = (id: string, start: number) =>
    `<video id="${id}" src="talk.mp4" muted data-start="${start}" data-duration="1" data-media-start="${start}" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover"></video>`;
  const html = `<!doctype html><html><head>${trackStackingStyle("main", [0, 2])}${titleStyle([])}</head><body><main id="main" data-composition-id="main" data-width="640" data-height="360" data-duration="3">${video("a", 0)}${video("b", 1)}${video("c", 2)}<div id="name" class="clip" data-start="0" data-duration="1" data-track-index="2"${title}>Name</div></main></body></html>`;
  const slide = (clipId: string): CommandInput => ({
    type: "setClip",
    clipId,
    keyframes: {
      position: [
        { frame: 0, value: { x: 0, y: 200 }, ease: "ease-out" },
        { frame: 15, value: { x: 0, y: 0 }, ease: "linear" },
      ],
    },
  });
  const plan = planDirectExport(
    edit(html, [
      slide("name"),
      {
        type: "setClip",
        clipId: "b",
        keyframes: {
          crop: [
            {
              frame: 0,
              value: { top: 0, right: 0, bottom: 0, left: 0 },
              ease: "linear",
            },
            {
              frame: 15,
              value: { top: 40, right: 0, bottom: 0, left: 0 },
              ease: "linear",
            },
          ],
        },
      },
    ]),
    fps,
    null,
  );
  if ("reason" in plan) throw new Error(plan.reason);
  expect(
    plan.segments.map((run) =>
      run.kind === "source"
        ? [run.start, run.end, run.overlays?.join() ?? null]
        : [run.start, run.end, run.reason],
    ),
  ).toEqual([
    [0, 30, "name"],
    [30, 60, 'The motion on "b" needs the browser'],
    [60, 90, null],
  ]);
});

test("keyframes that punch into footage draw from the source while the picture covers the frame", () => {
  const html = `<!doctype html><html><head><style>body{background:#000}</style>${trackStackingStyle("main", [0])}</head><body><main id="main" data-composition-id="main" data-width="640" data-height="360" data-duration="2"><video id="talk" src="talk.mp4" muted data-start="0" data-duration="1" data-media-start="0" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover"></video><video id="next" src="next.mp4" muted data-start="1" data-duration="1" data-media-start="0" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover"></video></main></body></html>`;
  const plan = (x: number, scale: number) =>
    planDirectExport(
      edit(html, [
        {
          type: "setClip",
          clipId: "talk",
          keyframes: {
            position: [
              { frame: 0, value: { x: 0, y: 0 }, ease: "linear" },
              { frame: 10, value: { x, y: 0 }, ease: "linear" },
            ],
            scale: [
              { frame: 0, value: { x: 1, y: 1 }, ease: "linear" },
              { frame: 10, value: { x: scale, y: scale }, ease: "linear" },
            ],
          },
        },
      ]),
      fps,
      null,
    );
  const punched = plan(30, 1.5);
  if ("reason" in punched) throw new Error(punched.reason);
  const [talk, next] = punched.segments;
  if (talk?.kind !== "source") throw new Error("The punch-in was captured.");
  expect(talk.zoom).toHaveLength(11);
  // Halfway in, 1.25x about the centre and 15 px right. Then it holds.
  expect(talk.zoom![5]).toEqual({
    start: 5,
    end: 6,
    scale: 1.25,
    x: -65,
    y: -45,
  });
  expect(talk.zoom![10]).toEqual({
    start: 10,
    end: 30,
    scale: 1.5,
    x: -130,
    y: -90,
  });
  expect(next).toMatchObject({ kind: "source", src: "next.mp4", start: 30 });
  // Moved further than the punch-in hides, or shrunk, it shows what lies beneath. Once it rests, it
  // draws where it stopped.
  for (const [x, scale] of [
    [170, 1.5],
    [0, 0.9],
  ] as const)
    expect(plan(x, scale)).toMatchObject({
      segments: [
        {
          start: 0,
          end: 10,
          placement: { beneath: "#000000" },
          moves: Array.from({ length: 10 }, (_, at) => ({
            start: at,
            x: Number(((x * at) / 10).toFixed(4)),
            scaleX: Number((1 + ((scale - 1) * at) / 10).toFixed(6)),
          })),
        },
        { start: 10, end: 30, placement: { x, scaleX: scale } },
        { kind: "source", start: 30 },
      ],
    });
});

test("a look above a title grades the title with its footage, and one below grades only the footage", () => {
  const look = (track: number) =>
    `<div id="look${track}" class="clip" data-start="0" data-duration="2" data-track-index="${track}" data-cutroom-adjustment data-color-grading="{&quot;adjust&quot;:{&quot;temperature&quot;:${track / 10}}}"></div>`;
  const title = titleAttributes(defaultTitle(fps), fps)
    .map(([name, value]) => (value === null ? "" : ` ${name}="${value}"`))
    .join("");
  const html = (clips: string, tracks: number[]) =>
    `<!doctype html><html><head>${trackStackingStyle("main", tracks)}${titleStyle([])}</head><body><main id="main" data-composition-id="main" data-width="640" data-height="360" data-duration="2"><video id="talk" src="talk.mp4" muted data-start="0" data-duration="2" data-media-start="0" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover"></video><div id="name" class="clip" data-start="1" data-duration="1" data-track-index="2"${title}>Name</div>${clips}</main></body></html>`;
  const grades = (clips: string, tracks = [0, 1, 2, 3]) => {
    const plan = planDirectExport(html(clips, tracks), fps, null);
    if ("reason" in plan) throw new Error(plan.reason);
    return plan.segments.map((run) =>
      run.kind === "source"
        ? [
            run.overlays?.join() ?? null,
            run.adjustments?.map(({ adjust }) => adjust?.temperature) ?? [],
            run.overTitle?.map(({ adjust }) => adjust?.temperature) ?? [],
          ]
        : run.reason,
    );
  };
  expect(grades(look(1) + look(3))).toEqual([
    [null, [0.1, 0.3], []],
    ["name", [0.1], [0.3]],
  ]);
  // A full-frame clip above the title hides it, so the title is not the top picture.
  expect(
    grades(
      '<video id="cover" src="cover.mp4" muted data-start="1" data-duration="1" data-media-start="0" data-track-index="3" style="position:absolute;inset:0;width:100%;height:100%"></video>',
      [0, 2, 3],
    ),
  ).toEqual([
    [null, [], []],
    [null, [], []],
  ]);
});

test("a vignette exports from the source over everything and beneath a title, but not under another", () => {
  const vignette = (track: number) =>
    `<div id="look${track}" class="clip" data-start="0" data-duration="2" data-track-index="${track}" data-cutroom-adjustment data-color-grading="{&quot;details&quot;:{&quot;vignette&quot;:0.4}}"></div>`;
  const title = titleAttributes(defaultTitle(fps), fps)
    .map(([name, value]) => (value === null ? "" : ` ${name}="${value}"`))
    .join("");
  const runs = (tracks: number[], page = "#000", scale = "") => {
    const plan = planDirectExport(
      `<!doctype html><html><head><style>body{background:${page}}</style>${trackStackingStyle("main", [0, 2, ...tracks].sort())}${titleStyle([])}</head><body><main id="main" data-composition-id="main" data-width="640" data-height="360" data-duration="2"><video id="talk" src="talk.mp4" muted data-start="0" data-duration="2" data-media-start="0" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover${scale}"></video><div id="name" class="clip" data-start="1" data-duration="1" data-track-index="2"${title}>Name</div>${tracks.map(vignette).join("")}</main></body></html>`,
      fps,
      null,
    );
    return ("reason" in plan ? plan.captures! : plan.segments).map((run) =>
      run.kind === "source"
        ? [
            run.vignette?.vignette,
            run.overlays?.join(),
            run.underVignette?.vignette,
          ]
        : run.reason,
    );
  };
  const browser = "The vignette needs the composited picture";
  const direct = [
    [0.4, undefined, undefined],
    [0.4, "name", undefined],
  ];
  expect(runs([3])).toEqual(direct);
  expect(runs([1])).toEqual([direct[0], [undefined, "name", 0.4]]);
  expect(runs([1, 3])).toEqual([browser, [0.4, "name", 0.4]]);
  expect(runs([3], "#000", ";scale:0.8")).toEqual(direct);
  // The browser darkens the picture and leaves the page colour around it alone.
  expect(runs([3], "#fff", ";scale:0.8")).toEqual([browser]);
});

test("a look's vignette exports from the source over a zoomed picture, unless the zoom moves the look too", () => {
  const region = {
    effect: "zoom",
    box: { x: 0.1, y: 0.1, width: 0.8, height: 0.8 },
  } as const;
  const grade = { details: { vignette: 0.4 } };
  const zoom: CommandInput = { type: "setClip", clipId: "v", region };
  const layer = (track: number, id: string, change: object): CommandInput[] => [
    {
      type: "insert",
      track,
      at: 0,
      clip: { kind: "adjustment", id, duration: 60 },
    },
    { type: "setClip", clipId: id, ...change },
  ];
  const runs = (commands: CommandInput[]) => {
    const plan = planDirectExport(edit(page(), commands), fps, null);
    return ("reason" in plan ? plan.captures! : plan.segments).map((run) =>
      run.kind === "source" ? [!!run.zoom, run.vignette?.vignette] : run.reason,
    );
  };
  const browser = "The vignette needs the composited picture";
  expect(runs([zoom, ...layer(1, "look", { grade })])).toEqual([[true, 0.4]]);
  expect(
    runs([...layer(1, "push", { region }), ...layer(2, "look", { grade })]),
  ).toEqual([[true, 0.4]]);
  expect(
    runs([...layer(1, "look", { grade }), ...layer(2, "push", { region })]),
  ).toEqual([browser]);
  expect(runs([{ ...zoom, grade }])).toEqual([browser]);
  // A look without a vignette grades the clip after its own.
  const warm = { adjust: { temperature: 0.2 } };
  expect(
    runs([
      { type: "setClip", clipId: "v", grade },
      ...layer(1, "look", { grade: warm }),
    ]),
  ).toEqual([[false, 0.4]]);
});

const video = (attributes = "", style = "") =>
  `<video id="v" src="v.mp4" muted data-start="0" data-duration="2" data-media-start="1" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain${style}"${attributes}></video>`;
const page = ({
  head = "",
  body = video(),
}: { head?: string; body?: string } = {}) =>
  `<!doctype html><html lang="en"><head><meta charset="UTF-8"><style>html,body{margin:0;background:#111}</style>${head}</head><body><main id="main" data-composition-id="main" data-width="640" data-height="360" data-duration="2" class="stage">${body}</main></body></html>`;

test("a hidden captions track does not force whole-frame capture for a title", () => {
  const titles: CommandInput[] = [
    {
      type: "insert",
      track: 1,
      at: 0,
      clip: { id: "title", kind: "title", text: "Chapter one", duration: 60 },
    },
  ];
  const src = "compositions/captions.html";
  const hiddenCaptions = edit(
    page(),
    [
      ...titles,
      {
        type: "insert",
        track: 2,
        at: 0,
        clip: { id: "captions", kind: "composition", src, duration: 60 },
      },
      { type: "setTrack", index: 2, enabled: false },
    ],
    new Map([[src, { id: "captions", width: "640", height: "360" }]]),
  );
  const plan = planDirectExport(edit(page(), titles), fps, null);
  expect(plan).toMatchObject({
    segments: [{ kind: "source", overlays: ["title"] }],
  });
  expect(planDirectExport(hiddenCaptions, fps, null)).toEqual(plan);
});

test("a cross dissolve blends the cut it reveals from the source, each side graded and placed, under the look", () => {
  const cut = (id: string, start: number) =>
    `<video id="${id}" src="${id}.mp4" muted data-start="${start}" data-duration="2" data-media-start="1" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover"></video>`;
  const html = (commands: CommandInput[]) =>
    edit(
      page({ body: cut("a", 0) + cut("b", 2) }).replace(
        'data-duration="2" class',
        'data-duration="4" class',
      ),
      [
        { type: "setClip", clipId: "a", grade: { adjust: { contrast: 0.2 } } },
        { type: "setClip", clipId: "b", scaleX: 1.2, scaleY: 1.2 },
        {
          type: "setTransition",
          from: "a",
          to: "b",
          transition: { duration: 15 },
        },
        {
          type: "insert",
          track: 2,
          at: 0,
          clip: { kind: "adjustment", id: "look", duration: 120 },
        },
        {
          type: "setClip",
          clipId: "look",
          grade: { adjust: { saturation: 0.2 } },
        },
        ...commands,
      ],
    );
  const runs = (html: string) => {
    const plan = planDirectExport(html, fps, null);
    if ("reason" in plan) throw new Error(plan.reason);
    return plan.segments.map((run) =>
      run.kind === "source"
        ? [
            run.start,
            run.end,
            run.src,
            run.placement?.scaleX ?? 1,
            run.dissolve ?? null,
            run.under ?? null,
            run.adjustments?.length ?? 0,
          ]
        : [run.start, run.end, run.reason],
    );
  };
  const contrast = { adjust: { contrast: 0.2 } };
  // A centred 15-frame dissolve brings "b" in over "a" from 7 frames before the cut.
  expect(runs(html([]))).toEqual([
    [0, 53, "a.mp4", 1, null, null, 1],
    [
      53,
      68,
      "b.mp4",
      1.2,
      { start: 53, frames: 15, edge: "in" },
      [{ src: "a.mp4", mediaStart: 1, clipStart: 0, grade: contrast }],
      1,
    ],
    [68, 120, "b.mp4", 1.2, null, null, 1],
  ]);
  // A faded cut beneath shows the page, which the look must not grade.
  expect(
    runs(html([{ type: "setClip", clipId: "a", opacity: 0.5 }]))[1],
  ).toEqual([
    53,
    68,
    "A colour adjustment grades a dissolve over the page colour",
  ]);
  // Where the cuts leave bars, a title over the dissolve must not let the look grade the bars.
  const narrow = { scaleX: 0.8, scaleY: 0.8 };
  expect(
    runs(
      html([
        { type: "setClip", clipId: "a", ...narrow },
        { type: "setClip", clipId: "b", ...narrow },
        {
          type: "insert",
          track: 1,
          at: 50,
          clip: { kind: "title", id: "name", text: "Name", duration: 30 },
        },
      ]),
    ).find(([start]) => start === 53),
  ).toEqual([
    53,
    68,
    "A colour adjustment grades a dissolve over the page colour",
  ]);
});

test("a blended clip draws from the source over the footage beneath it, except where something else must draw first", () => {
  const clip = (id: string, track: number, start: number, seconds: number) =>
    `<video id="${id}" src="${id}.mp4" muted data-start="${start}" data-duration="${seconds}" data-media-start="1" data-track-index="${track}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover"></video>`;
  const runs = (commands: CommandInput[]) => {
    const html = page({
      body: clip("a", 0, 0, 2) + clip("b", 0, 2, 2) + clip("leak", 1, 1, 2),
    }).replace('data-duration="2" class', 'data-duration="4" class');
    const plan = planDirectExport(
      edit(html, [
        { type: "setClip", clipId: "leak", style: { blend: "screen" } },
        ...commands,
      ]),
      fps,
      null,
    );
    if ("reason" in plan) throw new Error(plan.reason);
    return plan.segments.map((run) =>
      run.kind === "source"
        ? [
            run.start,
            run.end,
            ...(run.under ?? []).map(({ src }) => src),
            run.src,
            run.blend ?? null,
          ]
        : [run.start, run.end, run.reason],
    );
  };
  const blended = [
    [0, 30, "a.mp4", null],
    [30, 60, "a.mp4", "leak.mp4", "screen"],
    [60, 90, "b.mp4", "leak.mp4", "screen"],
    [90, 120, "b.mp4", null],
  ];
  expect(runs([])).toEqual(blended);
  expect(runs([{ type: "setClip", clipId: "leak", opacity: 0.4 }])).toEqual(
    blended,
  );
  // Its vignette darkens before it mixes, which only the browser draws.
  expect(
    runs([
      {
        type: "setClip",
        clipId: "leak",
        grade: { details: { vignette: 0.8 } },
      },
    ]),
  ).toEqual([
    [0, 30, "a.mp4", null],
    [30, 90, "The vignette needs the composited picture"],
    [90, 120, "b.mp4", null],
  ]);
  // The page colour is the only thing beneath it.
  expect(runs([{ type: "setClip", clipId: "a", enabled: false }])[1]).toEqual([
    30,
    60,
    "leak blends with the picture beneath it",
  ]);
  // The dissolve has to finish before the leak mixes with it.
  expect(
    runs([
      {
        type: "setTransition",
        from: "a",
        to: "b",
        transition: { duration: 10 },
      },
    ]),
  ).toContainEqual([55, 65, "leak blends with the picture beneath it"]);
});

test("a mask keeps the sources underneath visible through rotation and a dissolve", () => {
  const clip = (id: string, track: number, start: number, seconds: number) =>
    `<video id="${id}" src="${id}.mp4" muted data-start="${start}" data-duration="${seconds}" data-media-start="1" data-track-index="${track}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover"></video>`;
  const mask = {
    shape: "ellipse",
    box: { x: 0.275, y: 0.1, width: 0.45, height: 0.8 },
    feather: 54,
  } as const;
  const runs = (commands: CommandInput[]) => {
    const html = page({
      body: clip("a", 0, 0, 2) + clip("b", 0, 2, 2) + clip("cam", 1, 1, 2),
    }).replace('data-duration="2" class', 'data-duration="4" class');
    const plan = planDirectExport(
      edit(html, [
        { type: "setClip", clipId: "cam", scale: 0.4, style: { mask } },
        ...commands,
      ]),
      fps,
      null,
    );
    if ("reason" in plan) throw new Error(plan.reason);
    return plan.segments.map((run) =>
      run.kind === "source"
        ? [
            run.start,
            run.end,
            ...(run.under ?? []).map(({ src }) => src),
            run.src,
            run.clipMask ?? null,
          ]
        : [run.start, run.end, run.reason],
    );
  };
  const masked = [
    [0, 30, "a.mp4", null],
    [30, 60, "a.mp4", "cam.mp4", mask],
    [60, 90, "b.mp4", "cam.mp4", mask],
    [90, 120, "b.mp4", null],
  ];
  expect(runs([])).toEqual(masked);
  expect(
    runs([
      { type: "setClip", clipId: "cam", opacity: 0.4 },
      { type: "setClip", clipId: "cam", style: { blend: "screen" } },
    ]),
  ).toEqual(masked);
  // Over nothing but the page colour, it still draws from its source.
  expect(runs([{ type: "setClip", clipId: "a", enabled: false }])[1]).toEqual([
    30,
    60,
    "cam.mp4",
    mask,
  ]);
  expect(runs([{ type: "setClip", clipId: "cam", rotation: 10 }])).toEqual(
    masked,
  );
  // The dissolve has to finish before the masked clip covers part of it.
  expect(
    runs([
      {
        type: "setTransition",
        from: "a",
        to: "b",
        transition: { duration: 10 },
      },
    ]),
  ).toContainEqual([55, 65, "a.mp4", "b.mp4", "cam.mp4", mask]);
});

test("a dissolve into or out of a still plans the still for the server to size", () => {
  const video = (id: string, start: number) =>
    `<video id="${id}" src="${id}.mp4" muted data-start="${start}" data-duration="2" data-media-start="1" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover"></video>`;
  const still = (id: string, start: number) =>
    `<img id="${id}" class="clip" src="${id}.png" data-start="${start}" data-duration="2" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain">`;
  const dissolve = (body: string) => {
    const html = edit(
      page({ body }).replace(
        'data-duration="2" class',
        'data-duration="4" class',
      ),
      [
        {
          type: "setTransition",
          from: "a",
          to: "b",
          transition: { duration: 15 },
        },
      ],
    );
    const plan = planDirectExport(html, fps, null);
    if ("reason" in plan) throw new Error(plan.reason);
    return plan.segments.find((run) => run.kind === "source" && run.dissolve);
  };
  // Revealed by the video fading in over it.
  expect(dissolve(still("a", 0) + video("b", 2))).toMatchObject({
    src: "b.mp4",
    under: [{ src: "a.png", still: { fit: "contain" } }],
  });
  // Fading in over the video.
  expect(dissolve(video("a", 0) + still("b", 2))).toMatchObject({
    src: "b.png",
    still: { fit: "contain" },
    under: [{ src: "a.mp4" }],
  });
});

test("a cut photo still draws from its file", () => {
  const html = edit(
    page({
      body: `<img id="a" class="clip" src="a.webp" data-start="0" data-duration="2" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain">`,
    }),
    [{ type: "split", at: 30 }],
  );
  const plan = planDirectExport(html, fps, null);
  if ("reason" in plan) throw new Error(plan.reason);
  expect(plan.segments).toMatchObject([
    { kind: "source", src: "a.webp", start: 0, end: 30 },
    { kind: "source", src: "a.webp", start: 30, end: 60 },
  ]);
});

test("a linked clip held on one frame exports from its still", () => {
  const linked = `<video id="v" class="clip" src="v.mp4" muted data-start="0" data-duration="2" data-media-start="1" data-track-index="0" data-link="take" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain"></video><audio id="sound" src="v.mp4" data-start="0" data-duration="2" data-media-start="1" data-track-index="1" data-link="take"></audio>`;
  const held = edit(page({ body: linked }), [
    { type: "freeze", clipId: "v", at: 5, mode: "replace", id: "held" },
  ]);
  expect(held).toContain('data-link="take" data-timeline-label="Freeze"');
  expect(planDirectExport(held, fps, null)).toMatchObject({
    segments: [
      { kind: "source", src: "assets/freeze/held.png", start: 0, end: 60 },
    ],
  });
});

test("page styles that only reach inside a scene leave its footage on the source", () => {
  const captions = `<div id="captions" class="clip" data-composition-id="captions" data-composition-src="captions.html" data-start="0" data-duration="2" data-track-index="2"></div>`;
  const plan = (rule: string) =>
    planDirectExport(
      page({
        head: `<style>${rule}</style>`,
        body: video(' class="clip"') + captions,
      }),
      fps,
      null,
    );
  const word = '#main [data-composition-id="captions"] .caption-word';
  for (const rule of [
    `${word}{color:red;-webkit-text-stroke:8px #0b0b0b}`,
    `${word}>b,.caption-stage{left:1%}`,
  ])
    expect(plan(rule)).toMatchObject({
      segments: [{ kind: "source", src: "v.mp4", overlays: ["captions"] }],
    });
  // Captured alone, each of these would draw the captions differently.
  for (const rule of [
    `video~div .caption-word{color:red}`,
    `div:nth-child(2) .caption-word{color:red}`,
    `[data-start="0"] .caption-word{color:red}`,
    `${word}{mix-blend-mode:screen}`,
    `${word}{-webkit-backdrop-filter:blur(4px)}`,
    `${word}{backdrop-filter:var(--glass)}`,
    `${word}{visibility:visible}`,
    `@media print{${word}{color:red}}`,
  ])
    expect(plan(rule)).toHaveProperty("reason");
});

test("a logo above captions and titles draws from its file over their layers", () => {
  const box =
    "position:absolute;inset:0;width:100%;height:100%;object-fit:contain";
  const footage = (id: string, track: number) =>
    `<video id="${id}" src="${id}.mp4" muted data-start="0" data-duration="2" data-media-start="0" data-track-index="${track}" style="${box}"></video>`;
  const captions = `<div id="captions" class="clip" data-composition-id="captions" data-composition-src="captions.html" data-start="0" data-duration="2" data-track-index="2"></div>`;
  const logo = (style = "") =>
    `<img id="logo" class="clip" src="logo.png" data-start="0" data-duration="2" data-track-index="4" style="${box};scale:0.3${style}">`;
  const plan = (body: string) => {
    const planned = planDirectExport(page({ body }), fps, null);
    return "reason" in planned ? planned.captures : planned.segments;
  };
  expect(plan(footage("a", 0) + captions + logo(";opacity:0.5"))).toMatchObject(
    [
      {
        kind: "source",
        src: "a.mp4",
        overlays: [
          "captions",
          {
            src: "logo.png",
            still: { fit: "contain" },
            placement: { scaleX: 0.3, opacity: 0.5 },
          },
        ],
      },
    ],
  );
  // A look under the logo grades the pictures beneath it and leaves the logo alone.
  const look = (track: number) =>
    `<div id="look${track}" data-start="0" data-duration="2" data-track-index="${track}" data-cutroom-adjustment data-color-grading='{"adjust":{"contrast":0.3},"details":{"vignette":0.4}}'></div>`;
  expect(plan(footage("a", 0) + look(1) + logo())).toMatchObject([
    {
      kind: "source",
      src: "a.mp4",
      adjustments: [{ adjust: { contrast: 0.3 } }],
      underVignette: { vignette: 0.4 },
      overlays: [{ src: "logo.png" }],
    },
  ]);
  // A video over the captions still hides them, so the logo joins the pictures.
  const [hidden] =
    plan(footage("a", 0) + captions + footage("b", 3) + logo()) ?? [];
  expect(hidden).toMatchObject({ src: "logo.png", under: [{ src: "b.mp4" }] });
  expect(hidden).not.toHaveProperty("overlays");
  // The note names what lies over the captions, not the captions.
  expect(
    plan(
      footage("a", 0) +
        captions +
        footage("b", 3).replace("contain", "contain;scale:0.5") +
        logo(),
    ),
  ).toMatchObject([
    {
      kind: "capture",
      reason: '"b" needs the whole frame because it sits over "captions"',
    },
  ]);
  // Blending needs the captions and the footage as one picture.
  expect(
    plan(footage("a", 0) + captions + logo(";mix-blend-mode:screen")),
  ).toMatchObject([
    { kind: "capture", reason: expect.stringContaining("blends with") },
  ]);
});

test("a clip whose dissolves in and out overlap goes to the browser while they do", () => {
  const top = video(
    ' data-transition-in="dissolve" data-transition-in-duration="1.5" data-transition-out="dissolve" data-transition-out-duration="1.5"',
  ).replace('id="v"', 'id="top"');
  const plan = planDirectExport(
    page({ head: transitionStyle(), body: second(0) + top }),
    fps,
    null,
  );
  if ("reason" in plan) throw new Error(plan.reason);
  expect(plan.segments).toContainEqual({
    kind: "capture",
    start: 15,
    end: 45,
    reason: 'The dissolve on "top" needs the whole frame',
  });
});

test("a plain clip at 30000/1001 plans its source time from its own start", () => {
  const html = page({
    body: `<video id="v" src="v.mp4" muted data-start="0.033367" data-duration="1.001" data-media-start="1.25" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%"></video>`,
  }).replace('data-duration="2"', 'data-duration="1.034367"');
  expect(
    planDirectExport(html, { num: 30000, den: 1001 }, { start: 1, end: 31 }),
  ).toMatchObject({
    durationFrames: 31,
    segments: [{ start: 1, end: 31, src: "v.mp4", mediaStart: 1.25 }],
  });
});

test("a clip's constant speed or its ramp draws from the source", () => {
  const points = [
    { t: 0, v: 2, ease: "in-out" },
    { t: 1, v: 0.5 },
  ];
  const automation = JSON.stringify({
    version: 1,
    lanes: [{ target: "rate", points }],
  });
  const planned = (attributes: string) =>
    planDirectExport(page({ body: video(attributes) }), fps, null);
  expect(planned(' data-playback-rate="2"')).toMatchObject({
    segments: [{ kind: "source", src: "v.mp4", playbackRate: 2 }],
  });
  expect(planned(` data-automation='${automation}'`)).toMatchObject({
    segments: [
      {
        kind: "source",
        src: "v.mp4",
        playbackRate: { target: "rate", points },
      },
    ],
  });
});

test("motion blur sends only the frames where something moves to the browser", () => {
  const title = titleAttributes(defaultTitle(fps), fps)
    .map(([name, value]) => (value === null ? "" : ` ${name}="${value}"`))
    .join("");
  const clip = (id: string, start: number) =>
    `<video id="${id}" src="${id}.mp4" muted data-start="${start}" data-duration="2" data-media-start="0" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover"></video>`;
  const html = `<!doctype html><html><head>${trackStackingStyle("main", [0, 2])}${titleStyle([])}</head><body><main id="main" data-composition-id="main" data-width="640" data-height="360" data-duration="6" data-motion-blur="on" data-motion-blur-events="on">${clip("fast", 0)}${clip("slow", 2)}${clip("still", 4)}<div id="name" class="clip" data-start="4" data-duration="2" data-track-index="2"${title}>Name</div></main></body></html>`;
  const push = (
    clipId: string,
    scale: number,
    frames: number,
  ): CommandInput => ({
    type: "setClip",
    clipId,
    keyframes: {
      scale: [
        { frame: 20, value: { x: 1, y: 1 }, ease: "linear" },
        { frame: 20 + frames, value: { x: scale, y: scale }, ease: "linear" },
      ],
    },
  });
  // One punches in by half over 10 frames, the other creeps in by a hundredth over 30.
  const plan = planDirectExport(
    edit(html, [push("fast", 1.5, 10), push("slow", 1.01, 30)]),
    fps,
    null,
  );
  if ("reason" in plan) throw new Error(plan.reason);
  const runs = plan.segments.map((run) =>
    run.kind === "source"
      ? [run.src, run.start, run.end]
      : [run.reason, run.start, run.end],
  );
  expect(runs.slice(0, 5)).toEqual([
    ["fast.mp4", 0, 18],
    ['Motion blur on "fast" needs the browser', 18, 32],
    ["fast.mp4", 32, 60],
    ["slow.mp4", 60, 120],
    ['Motion blur on "name" needs the browser', 120, runs[4]![2]],
  ]);
  // The title holds between its entrance and exit.
  expect(runs.slice(5)).toEqual([
    ["still.mp4", runs[4]![2], runs[6]![1]],
    ['Motion blur on "name" needs the browser', runs[6]![1], 180],
  ]);
});

const second = (track: number) =>
  `<video id="w" src="w.mp4" muted data-start="0" data-duration="2" data-track-index="${track}" style="position:absolute;inset:0;width:100%;height:100%"></video>`;
const layer = `<style>@layer cutroom-tracks{${[0, 1]
  .map(
    (track) =>
      `:where([data-composition-id="main"] [data-start][data-track-index="${track}"]:not(audio)){z-index:${track}}`,
  )
  .join("")}}</style>`;
const sources = (html: string) => {
  const plan = planDirectExport(html, fps, null);
  return "segments" in plan
    ? plan.segments.map((segment) =>
        segment.kind === "source" ? segment.src : "capture",
      )
    : plan.reason;
};

test("of two full-frame videos, the one painted last exports from its source", () => {
  // Same level: document order decides.
  expect(sources(page({ body: video() + second(0) }))).toEqual(["w.mp4"]);
  // Cutroom's track layer puts the higher track on top wherever it is in the document.
  expect(sources(page({ head: layer, body: second(1) + video() }))).toEqual([
    "w.mp4",
  ]);
  // Any other z-index could reorder them.
  expect(
    sources(
      page({ head: "<style>.x{z-index:2}</style>", body: video() + second(0) }),
    ),
  ).toBe('"v", "w" have authored layer order');
});

test("every run under a title is captured, however many, and the frames between draw from the source", () => {
  const title = (start: number) =>
    `<div id="t${start}" class="clip" data-start="${start}" data-duration="0.5" data-track-index="1">Hi</div>`;
  const long = (titles: number[]) =>
    page({
      body:
        video().replace('data-duration="2"', 'data-duration="5"') +
        titles.map(title).join(""),
    }).replace('data-duration="2" class', 'data-duration="5" class');
  expect(sources(long([1, 2, 3, 4]))).toEqual([
    "v.mp4",
    "capture",
    "v.mp4",
    "capture",
    "v.mp4",
    "capture",
    "v.mp4",
    "capture",
    "v.mp4",
  ]);
});

const placed = (html: string) => {
  const plan = planDirectExport(html, fps, null);
  if ("reason" in plan) return plan.reason;
  const [segment] = plan.segments;
  return segment?.kind === "source"
    ? { still: segment.still, placement: segment.placement }
    : "capture";
};

test("the inspector's Position, Scale, Rotation, Crop and Opacity draw from the source over the page colour", () => {
  expect(
    placed(
      page({
        body: video(
          ' data-x="40" data-y="-12.5" data-hf-edit-base-x="0" data-hf-edit-base-y="0"',
          ";scale:0.5 0.6;rotate:12deg;clip-path:inset(4px 8px 0px 2px);opacity:0.75",
        ),
      }),
    ),
  ).toEqual({
    still: undefined,
    placement: {
      x: 40,
      y: -12.5,
      scaleX: 0.5,
      scaleY: 0.6,
      rotation: 12,
      crop: { top: 4, right: 8, bottom: 0, left: 2 },
      opacity: 0.75,
      beneath: "#111111",
    },
  });
  // Cutroom's image clips plan as stills; the server reads their size before export.
  expect(
    placed(
      page({
        body: `<img id="i" class="clip" src="i.png" data-start="0" data-duration="2" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain">`,
      }),
    ),
  ).toMatchObject({ still: { fit: "contain" }, placement: { scaleX: 1 } });
});

function pairedAngles() {
  const size = { width: 1920, height: 1080 };
  const parsed = parseComposition(
    page({ body: video() + second(1) })
      .replace(
        'data-width="640" data-height="360"',
        'data-width="1920" data-height="1080"',
      )
      .replaceAll("<video ", '<video data-link="pair" '),
    emptyTimelineSettings(),
  );
  return { size, parsed };
}

test("Camera exports the full 1440p angle at 1080p unless a head box frames it", () => {
  const { size, parsed } = pairedAngles();
  const camera = (head?: typeof DEFAULT_HEAD) => {
    const timeline = applyAll(
      {
        ...parsed.timeline,
        sources: {
          "v.mp4": {
            role: "camera",
            size: { width: 2560, height: 1440 },
            head,
          },
          "w.mp4": { role: "screen", size },
        },
      },
      [
        CommandSchema.parse({
          type: "setScene",
          from: 0,
          to: 60,
          scene: "camera",
        }),
      ],
      { frameSize: size, newId: countingIds },
    );
    return planDirectExport(
      patchComposition(parsed, timeline, new Map()),
      fps,
      null,
    );
  };
  const full = camera();
  expect(full).toMatchObject({ segments: [{ kind: "source", src: "v.mp4" }] });
  if ("segments" in full)
    expect(full.segments[0]).not.toHaveProperty("placement");
  expect(camera(DEFAULT_HEAD)).toMatchObject({
    segments: [
      { kind: "source", src: "v.mp4", placement: { y: 108, scaleX: 1.3333 } },
    ],
  });
  expect(
    camera({ ...DEFAULT_HEAD, x: DEFAULT_HEAD.x + 0.5 / 2560 }),
  ).toMatchObject({ reason: "v crops part of a pixel" });
});

test("Inset keeps its fractional camera crop in both the export and viewer plans", () => {
  const { size, parsed } = pairedAngles();
  for (const head of [
    undefined,
    { x: 0.38, y: 0.19, width: 0.27, height: 0.52 },
  ]) {
    const timeline = applyAll(
      {
        ...parsed.timeline,
        sources: {
          "w.mp4": { role: "camera", size, head },
          "v.mp4": { role: "screen", size },
        },
      },
      [
        CommandSchema.parse({
          type: "setScene",
          from: 0,
          to: 60,
          scene: "inset",
        }),
      ],
      { frameSize: size, newId: countingIds },
    );
    const html = patchComposition(parsed, timeline, new Map());
    const plan = DirectPlanSchema.parse(planDirectExport(html, fps, null));
    expect(plan.segments).toMatchObject([
      {
        kind: "source",
        src: "w.mp4",
        placement: {
          crop: timeline.clips.find((clip) => clip.id === "w")!.crop,
        },
        under: [{ src: "v.mp4" }],
      },
    ]);
    expect(planPreviewPipeline(html, fps)).toMatchObject({
      drawable: { w: "fill", v: "contain" },
    });
  }
});

test("up to four placed pictures stack over the page colour, turned or see-through ones too", () => {
  const under = (style = "", id = "under") =>
    second(0).replace('id="w"', `id="${id}"`).replace('100%"', `100%${style}"`);
  const stack = (html: string) => {
    const plan = planDirectExport(html, fps, null);
    if ("reason" in plan) return plan.reason;
    const [segment] = plan.segments;
    return segment?.kind === "source"
      ? [segment, ...(segment.under ?? [])].map(
          ({ src, placement }) => `${src} ${placement?.beneath ?? "-"}`,
        )
      : "capture";
  };
  // An inset over a full-frame picture, which covers the page.
  expect(stack(page({ body: under() + video("", ";scale:0.25") }))).toEqual([
    "v.mp4 -",
    "w.mp4 -",
  ]);
  // Side by side: neither covers the frame, so the page colour shows around them.
  expect(
    stack(page({ body: under(";scale:0.5") + video("", ";scale:0.5") })),
  ).toEqual(["v.mp4 -", "w.mp4 #111111"]);
  // The same layout written by a scene.
  const scene = ' data-cutroom-scene="side"';
  expect(
    stack(
      page({
        body:
          under(";scale:0.5").replace("<video ", `<video${scene} `) +
          video(scene, ";scale:0.5"),
      }),
    ),
  ).toEqual(["v.mp4 -", "w.mp4 #111111"]);
  // A punch-in covers the frame, so nothing beneath it is drawn.
  expect(stack(page({ body: under() + video("", ";scale:1.2") }))).toEqual([
    "v.mp4 -",
  ]);
  expect(
    stack(
      page({
        body:
          ["a", "b", "c", "d"].map((id) => under(";scale:0.5", id)).join("") +
          video("", ";scale:0.5"),
      }),
    ),
  ).toBe("More than four pictures show at once");
  for (const style of [";opacity:0.5", ";scale:0.5;rotate:5deg"])
    expect(stack(page({ body: under() + video("", style) }))).toEqual([
      "v.mp4 -",
      "w.mp4 -",
    ]);
  // A page without a known colour of its own shows the browser's default.
  expect(
    placed(
      page({ body: video("", ";scale:0.5") }).replace(
        "html,body{margin:0;background:#111}",
        "html,body{margin:0}",
      ),
    ),
  ).toBe("v shows what lies beneath it");
  // Two different colours could each show.
  expect(
    placed(
      page({
        head: "<style>.stage{background:#222}</style>",
        body: video("", ";scale:0.5"),
      }),
    ),
  ).toBe("v shows what lies beneath it");
});

test("the page the cases below change exports from the source", () => {
  expect(planDirectExport(page(), fps, null)).toHaveProperty("segments");
});

test("Main effects and gain leave the picture on the source", () => {
  const mixed = edit(page(), [
    {
      type: "setMaster",
      volume: 0.5,
      fx: [{ type: "compressor" }, { type: "limiter" }],
    },
  ]);
  expect(planDirectExport(mixed, fps, null)).toEqual(
    planDirectExport(page(), fps, null),
  );
});

test("attributes that change nothing drawn leave an authored video on the source", () => {
  expect(
    planDirectExport(
      page({ body: video(' playsinline preload="auto" aria-hidden="true"') }),
      fps,
      null,
    ),
  ).toEqual(planDirectExport(page(), fps, null));
});

test("volume automation on a silent video leaves the picture on the source", () => {
  const automation = `data-automation='{"version":1,"lanes":[{"target":"volume","points":[{"t":0,"v":1},{"t":1,"v":0}]}]}'`;
  for (const speed of ["", ' data-playback-rate="2"'])
    expect(
      planDirectExport(
        page({ body: video(`${speed} ${automation}`) }),
        fps,
        null,
      ),
    ).toEqual(planDirectExport(page({ body: video(speed) }), fps, null));
});

// Each of these draws something FFmpeg's plain copy of the source would not, so it must use the browser.
for (const [name, html] of [
  [
    "automation Cutroom cannot read",
    page({ body: video(` data-automation='{"lanes":'`) }),
  ],
  ["a translate of its own", page({ body: video("", ";translate:10px 0px") })],
  ["a transform", page({ body: video("", ";transform:scale(1.2)") })],
  [
    "a crop between pixels",
    page({ body: video("", ";clip-path:inset(10.5px 0px 0px 0px)") }),
  ],
  [
    "an opacity Cutroom cannot read",
    page({ body: video("", ";opacity:var(--fade)") }),
  ],
  ["a position without its baseline", page({ body: video(' data-x="40"') })],
  [
    "an image with a class of its own",
    page({
      body: `<img id="i" class="clip logo" src="i.png" data-start="0" data-duration="2" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%">`,
    }),
  ],
  ["a transition", page({ body: video(' data-transition-in="dissolve"') })],
  ["a class of its own", page({ body: video(' class="clip camera"') })],
  ["its own sound", page({ body: video().replace(" muted", "") })],
  [
    "an authored script",
    page({ head: "<script>gsap.to('#v',{x:9})</script>" }),
  ],
  [
    "a stylesheet on video",
    page({ head: "<style>video{filter:blur(2px)}</style>" }),
  ],
  [
    "a stylesheet that names the video in capitals",
    page({ head: "<style>VIDEO[SRC]{filter:blur(2px)}</style>" }),
  ],
  [
    "a pseudo-element on the stage",
    page({ head: '<style>.stage::after{content:"";background:red}</style>' }),
  ],
  [
    "!important",
    page({ head: "<style>.title{visibility:visible!important}</style>" }),
  ],
  ["a resized stage", page({ head: "<style>.stage{width:50%}</style>" })],
  ["an element without timing", page({ body: `${video()}<div>logo</div>` })],
  ["text outside a clip", page({ body: `${video()}hello` })],
  [
    "a start between frames",
    page({ body: video().replace('data-start="0"', 'data-start="0.01"') }),
  ],
  [
    "a linked stylesheet",
    page({ head: '<link rel="stylesheet" href="a.css">' }),
  ],
] as const)
  test(`a clip with ${name} uses the browser`, () => {
    expect(planDirectExport(html, fps, null)).toHaveProperty("reason");
  });

test("a script, stylesheet, frame or event handler anywhere in the composition sends the export to frame capture", () => {
  const plain = (extra: string) =>
    `<!doctype html><html><head><style>html,body{margin:0;background:#111}</style></head><body><main id="main" data-composition-id="main" data-width="1920" data-height="1080" data-duration="2">
${extra}
<video id="v" src="talk.mp4" muted data-start="0" data-duration="2" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%"></video></main></body></html>`;
  // Beneath the video for its whole length, each would be ignored if only the top clip counted.
  const under = (inner: string, attributes = "") =>
    plain(
      `<div id="note" class="clip" data-start="0" data-duration="2" data-track-index="0"${attributes}>${inner}</div>`,
    );
  expect(planDirectExport(under("Name"), fps, null)).toMatchObject({
    segments: [{ kind: "source" }],
  });
  const cases: [string, string][] = [
    [
      under("<script>document.querySelector('video').style.scale = 2</script>"),
      "note has a <script>",
    ],
    [under("<style>video{filter:invert(1)}</style>"), "note has a <style>"],
    [
      under(`<img src="x.png" onerror="document.body.remove()">`),
      "note has an onerror handler",
    ],
    [
      under(`<svg onload="document.body.remove()"></svg>`),
      "note has an onload handler",
    ],
    [
      under(`<svg><script>document.body.remove()</script></svg>`),
      "note has a <script>",
    ],
    [
      under(
        `<iframe srcdoc="<script>parent.document.body.remove()</script>"></iframe>`,
      ),
      "note has a <iframe>",
    ],
    [under(`<object data="movie.swf"></object>`), "note has a <object>"],
    [
      under("Name", ` onclick="document.body.remove()"`),
      "note has an onclick handler",
    ],
    [
      plain(`<script>document.body.remove()</script>`),
      "the composition has a <script>",
    ],
  ];
  for (const [html, reason] of cases)
    expect(planDirectExport(html, fps, null)).toEqual({ reason });
});

test("a clip of another shape shows what lies beneath it, and only its own frames need the browser when it crops part of a pixel", () => {
  const video = (id: string, src: string, start: number, extra = "") =>
    `<video id="${id}" src="${src}" muted data-start="${start}" data-duration="1" data-media-start="0" data-track-index="${id === "broll" ? 1 : 0}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain${extra}"></video>`;
  const html = (extra = "") =>
    `<!doctype html><html><head><style>body { background: #000000; }</style></head><body><main id="main" data-composition-id="main" data-width="1080" data-height="1920" data-duration="3">${[
      video("a", "tall.mp4", 0),
      video("b", "tall.mp4", 1),
      video("c", "tall.mp4", 2),
      video("broll", "wide.mp4", 1, extra),
    ].join("")}</main></body></html>`;
  const shapes = new Map([["wide.mp4", { width: 1920, height: 1080 }]]);
  const kinds = (extra?: string) => {
    const plan = planDirectExport(
      html(extra),
      fps,
      null,
      undefined,
      undefined,
      undefined,
      shapes,
    );
    if ("reason" in plan) throw new Error(plan.reason);
    return plan.segments.map(({ start, end, ...segment }) => [
      start,
      end,
      segment.kind === "capture"
        ? segment.reason
        : [...(segment.under ?? []), segment].map(({ src }) => src),
    ]);
  };
  expect(kinds()).toEqual([
    [0, 30, ["tall.mp4"]],
    [30, 60, ["tall.mp4", "wide.mp4"]],
    [60, 90, ["tall.mp4"]],
  ]);
  // Scaled to cover the frame, it hides the clip beneath.
  expect(kinds(";scale:3.2")[1]).toEqual([30, 60, ["wide.mp4"]]);
  expect(kinds(";scale:1.3;clip-path:inset(701px 0px 0px 0px)")).toEqual([
    [0, 30, ["tall.mp4"]],
    [30, 60, "broll crops part of a pixel"],
    [60, 90, ["tall.mp4"]],
  ]);
});
