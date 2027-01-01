import { expect, test } from "bun:test";
import { lintProject } from "@hyperframes/core/lint";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fontFaceRule, withFontRules } from "../src/server/fonts/project";
import { createLinter } from "../src/server/hyperframes/lint";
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
  TrackSchema,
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

test("a sound fade on a clip without sound says the picture does not fade", () => {
  const clip = (markup: string) =>
    lintRootTimeline(
      fresh.replace("</main>", `${markup}</main>`),
      "index.html",
    ).map(({ code, elementId, severity }) => ({ code, elementId, severity }));
  const timing = 'data-start="1" data-duration="1" data-track-index="0"';
  for (const markup of [
    `<img id="x" class="clip" src="black.png" ${timing} data-fade-in="0.233333">`,
    `<video id="x" src="roll.mp4" muted data-has-audio="false" ${timing} data-fade-out="0.5"></video>`,
  ])
    expect(clip(markup)).toEqual([
      { code: "fade_without_sound", elementId: "x", severity: "warning" },
    ]);
  for (const markup of [
    `<img id="x" class="clip" src="black.png" ${timing} data-fade-in="0">`,
    `<video id="x" src="talk.mp4" muted data-has-audio="true" ${timing} data-fade-in="0.2"></video>`,
    `<audio id="x" src="music.mp3" ${timing} data-fade-in="0.2"></audio>`,
    `<div id="x" class="clip" data-composition-id="x" data-composition-src="compositions/x.html" ${timing} data-fade-in="0.2"></div>`,
  ])
    expect(clip(markup)).toEqual([]);
});

test("starter CSS, managed fonts and timeline edit output are valid on a root timeline", () => {
  expect(lintRootTimeline(fresh, "index.html")).toEqual([]);
  // A project made when new projects started on #111111 is still unedited.
  expect(
    lintRootTimeline(
      fresh.replace("background: #000;", "background: #111111;"),
      "index.html",
    ),
  ).toEqual([]);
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

test("razored sound that only touches is not reported as overlapping", async () => {
  const page = timelinePage({
    name: "Razors",
    width: 1920,
    height: 1080,
    fps: { num: 60, den: 1 },
    duration: 100,
  });
  const parsed = parseComposition(
    page.replace(
      "</main>",
      `<audio id="talk" src="talk.wav" data-start="0" data-duration="100" data-media-start="0" data-track-index="0"></audio></main>`,
    ),
    emptyTimelineSettings(),
    { mediaLengths: new Map([["talk.wav", 200]]) },
  );
  const origins = new Map<string, ClipOrigin>();
  // At 60 fps, 48.966667 + 1.266667 passes the next piece's 50.233333 by a microsecond.
  const razored = canonicalTimeline(
    applyAll(
      parsed.timeline,
      [2938, 3014].map((at) => CommandSchema.parse({ type: "split", at })),
      {
        onCreate: (id, origin) => origins.set(id, origin),
        newId: countingIds,
      },
    ),
  );
  const directory = await mkdtemp(join(tmpdir(), "cutroom-touching-"));
  const overlaps = async (html: string) => {
    await writeFile(join(directory, "index.html"), html);
    const lint = await lintProject(directory);
    return lint.results
      .flatMap(({ result }) => result.findings)
      .filter(({ code }) => code === "duplicate_audio_track").length;
  };
  try {
    const html = patchComposition(parsed, razored, origins);
    expect(html).toContain('data-start="48.966667" data-duration="1.266667"');
    expect(await overlaps(html)).toBe(0);
    // A frame of real overlap still layers sound.
    expect(
      await overlaps(
        html.replace('data-start="50.233333"', 'data-start="50.216667"'),
      ),
    ).toBe(1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a dissolve's crossfading sound is not reported as layered, and an overlap without one still is", async () => {
  const page = timelinePage({
    name: "Dissolve",
    width: 1920,
    height: 1080,
    fps: { num: 30, den: 1 },
    duration: 20,
  });
  const parsed = parseComposition(
    page.replace(
      "</main>",
      `<audio id="talk" src="talk.wav" data-start="0" data-duration="20" data-media-start="5" data-track-index="0"></audio></main>`,
    ),
    emptyTimelineSettings(),
    { mediaLengths: new Map([["talk.wav", 60]]) },
  );
  const origins = new Map<string, ClipOrigin>();
  const dissolved = canonicalTimeline(
    applyAll(
      parsed.timeline,
      [
        { type: "split", at: 300 },
        {
          type: "setTransition",
          from: "talk",
          to: "talk-2",
          transition: { duration: 30 },
        },
      ].map((command) => CommandSchema.parse(command)),
      {
        onCreate: (id, origin) => origins.set(id, origin),
        newId: countingIds,
      },
    ),
  );
  const directory = await mkdtemp(join(tmpdir(), "cutroom-dissolve-lint-"));
  const linter = createLinter();
  const layered = async (html: string) => {
    await writeFile(join(directory, "index.html"), html);
    const { results, totalWarnings } = await linter.project(directory);
    const findings = results
      .flatMap(({ result }) => result.findings)
      .filter(({ code }) => code === "duplicate_audio_track");
    return { findings, totalWarnings };
  };
  try {
    const html = patchComposition(parsed, dissolved, origins);
    const dissolve = await layered(html);
    expect(dissolve.findings).toEqual([]);
    // The same two elements, still overlapping, with the transition taken off the later one.
    const overlap = await layered(
      html.replace(/ data-transition-in(?:-[a-z]+)?="[^"]*"/g, ""),
    );
    expect(
      overlap.findings.map(({ elementId, relatedElementId }) => [
        elementId,
        relatedElementId,
      ]),
    ).toEqual([["talk", "talk-2"]]);
    expect(overlap.totalWarnings).toBe(dissolve.totalWarnings + 1);
  } finally {
    await linter.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a look's track stacking is Cutroom's own, with an empty track above the clips", () => {
  const page = fresh.replace(
    "</main>",
    `<video id="a" src="talk.mp4" muted data-start="0" data-duration="3" data-media-start="0" data-track-index="0"></video>\n</main>`,
  );
  // The sidecar knows an empty V4, which the look sits above; lint reads the page alone.
  const parsed = parseComposition(page, {
    ...emptyTimelineSettings(),
    tracks: [
      TrackSchema.parse({
        index: 3,
        kind: "video",
        name: null,
        locked: false,
        autoSelect: true,
        syncLock: true,
      }),
    ],
  });
  const graded = patchComposition(
    parsed,
    canonicalTimeline(
      applyAll(parsed.timeline, [
        CommandSchema.parse({
          type: "setLook",
          grade: { adjust: { temperature: 0.1 } },
        }),
      ]),
    ),
    new Map(),
  );
  expect(graded).toContain('data-track-index="4"');
  expect(lintRootTimeline(graded, "index.html")).toEqual([]);
});

test("a stock HyperFrames root lints as HyperFrames does, with Cutroom's advice as notes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cutroom-stock-lint-"));
  await writeFile(
    join(directory, "index.html"),
    [
      '<!doctype html><html><head><script src="https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js"></script>',
      "<style>#title { color: #111; }</style></head><body>",
      '<div id="root" data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="4">',
      '<div id="title" class="clip" data-start="0" data-duration="4" data-track-index="1">Title</div>',
      '<script>window.__timelines = window.__timelines || {}; const tl = gsap.timeline({ paused: true }); tl.from("#title", { opacity: 0, duration: 1 }, 0); window.__timelines["main"] = tl;</script>',
      "</div></body></html>",
    ].join("\n"),
  );
  const linter = createLinter();
  try {
    const hyperframes = await lintProject(directory);
    const cutroom = await linter.project(directory);
    expect([cutroom.totalErrors, cutroom.totalWarnings]).toEqual([
      hyperframes.totalErrors,
      hyperframes.totalWarnings,
    ]);
    expect(
      cutroom.results
        .flatMap(({ result }) => result.findings)
        .filter(({ code }) => code.startsWith("cutroom_"))
        .map(({ code, severity, line }) => [code, severity, line]),
    ).toEqual([
      ["cutroom_root_timeline_stylesheet", "info", 2],
      ["cutroom_root_timeline_script", "info", 5],
    ]);
  } finally {
    await linter.close();
    await rm(directory, { recursive: true });
  }
});

test("a clip that reaches the end of a picture starting after its sound holds no frame", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cutroom-late-picture-"));
  try {
    for (const [name, lead] of [
      ["late.mp4", "0.5"],
      ["late.ts", "0.5"],
      ["both-late.ts", "0"],
    ] as const)
      expect(
        spawnSync("ffmpeg", [
          ...["-v", "error", "-itsoffset", lead, "-f", "lavfi"],
          ...["-i", "testsrc2=s=64x36:r=30:d=2", "-f", "lavfi"],
          ...["-i", "sine=d=2.5", "-c:v", "libx264", "-bf", "0"],
          ...["-fps_mode", "passthrough", "-c:a", "aac", join(dir, name)],
        ]).status,
      ).toBe(0);
    const video = (id: string, src: string, start: number, duration: number) =>
      `<video id="${id}" src="${src}" muted data-start="${start}" data-duration="${duration}" data-media-start="1" data-track-index="0"></video>`;
    await writeFile(
      join(dir, "index.html"),
      fresh.replace(
        "</main>",
        [
          video("whole", "late.mp4", 0, 1.5),
          video("long", "late.mp4", 1.5, 2),
          video("whole-ts", "late.ts", 3.5, 1.5),
          video("long-ts", "both-late.ts", 5, 1.5),
          "</main>",
        ].join("\n"),
      ),
    );
    const held = (await lintProject(dir)).results
      .flatMap(({ result }) => result.findings)
      .filter(({ code }) => code === "video_slot_outlasts_source")
      .map(({ elementId, message }) => [elementId, message]);
    expect(held).toEqual([
      ["long", expect.stringContaining("runs out after 1.5s of its 2s slot")],
      // AAC opens 21 ms before the picture, and a transport stream counts from there.
      [
        "long-ts",
        expect.stringContaining("runs out after 1.02s of its 1.5s slot"),
      ],
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
