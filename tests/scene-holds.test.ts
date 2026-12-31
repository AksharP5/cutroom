import { expect, test } from "bun:test";
import { applyAll } from "../src/shared/timeline/apply";
import {
  CommandSchema,
  emptyTimelineSettings,
} from "../src/shared/timeline/schema";
import type {
  Clip,
  CommandInput,
  Timeline,
} from "../src/shared/timeline/schema";
import {
  parseComposition,
  patchComposition,
  settingsOf,
  storedTimeline,
  timelineReadbackMatches,
} from "../src/server/timeline/composition";
import { DEFAULT_HEAD, sceneAt, sceneRuns } from "../src/shared/timeline/scene";
import { planFormat } from "../src/server/timeline/format";
import { lintEdit } from "../src/server/hyperframes/editLint";
import { planDirectExport } from "../src/server/hyperframes/directPlan";
import { planPreviewPipeline } from "../src/server/hyperframes/pipelinePlan";
import { visibleAt, waitingForAngle } from "../src/client/pipeline/layers";

const fitted =
  'style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain"';
const page = (
  body: string,
) => `<!doctype html><html><head></head><body><main id="main" data-composition-id="main" data-fps="30" data-duration="14" data-width="1920" data-height="1080">
${body}
</main></body></html>`;
const takeHtml = (camAudio = false) =>
  page(`<video id="scr" muted src="screen.mp4" data-link="take" data-start="0" data-duration="6" data-track-index="0" ${fitted}></video>
<video id="cam"${camAudio ? "" : " muted"} src="camera.mp4" data-link="take" data-start="0" data-duration="6" data-track-index="1" ${fitted}></video>
${
  camAudio
    ? ""
    : `<audio id="voice" src="camera.mp4" data-link="take" data-start="0" data-duration="6" data-track-index="2"></audio>
<audio id="next" src="camera.mp4" data-start="6" data-duration="6" data-media-start="9" data-track-index="2"></audio>`
}`);
const mediaLengths = new Map([
  ["camera.mp4", 24],
  ["screen.mp4", 24],
]);
const frameSize = { width: 1920, height: 1080 };
let ids = 0;
const origins = new Map();
const run = (timeline: Timeline, commands: CommandInput[]) =>
  applyAll(
    timeline,
    commands.map((c) => CommandSchema.parse(c)),
    {
      mediaLengths,
      frameSize,
      mediaSizes: new Map([
        [
          "camera.mp4",
          timeline.sources?.["camera.mp4"]?.size ?? {
            width: 1920,
            height: 1080,
          },
        ],
        ["screen.mp4", { width: 1280, height: 720 }],
      ]),
      newId: (base) => `${base}-${++ids}`,
      onCreate: (id, origin) => origins.set(id, origin),
    },
  );
/** Applies, writes the HTML and reads it back, as the editor's routes do. */
function save(html: string, timeline: Timeline, commands: CommandInput[]) {
  const parsed = parseComposition(html, settingsOf(timeline), { mediaLengths });
  const after = run(parsed.timeline, commands);
  const written = patchComposition(parsed, after, origins);
  const reread = parseComposition(written, settingsOf(after), { mediaLengths });
  expect(timelineReadbackMatches(reread.timeline, after)).toBe(true);
  return { html: written, timeline: reread.timeline };
}
function setup(camAudio = false) {
  const html = takeHtml(camAudio);
  const { timeline } = parseComposition(html, emptyTimelineSettings(), {
    mediaLengths,
  });
  return save(html, timeline, [
    ...(["camera", "screen"] as const).map((role) => ({
      type: "setSource" as const,
      src: `${role}.mp4`,
      role,
      take: { id: "demo", offset: 0 },
    })),
    ...(camAudio
      ? []
      : [
          {
            type: "setClip" as const,
            clipId: "voice",
            fx: [{ preset: "voice-clean" }],
          },
          {
            type: "setTransitions" as const,
            cuts: [
              {
                from: "voice",
                to: "next",
                transition: {
                  kind: "dissolve",
                  duration: 24,
                  alignment: "center",
                },
              },
            ],
          },
        ]),
    { type: "setScene", from: 0, to: 180, scene: "side" },
  ] as CommandInput[]);
}
const cam = (t: Timeline) => t.clips.find((c) => c.id === "cam")!;
/** Each held clip's steps, as the routes pass the planners what the read verified. */
const layouts = (timeline: Timeline) =>
  new Map(
    timeline.clips.flatMap((clip) =>
      clip.sceneSteps ? [[clip.id, clip.sceneSteps] as const] : [],
    ),
  );
const sound = (t: Timeline) =>
  t.clips
    .filter((c) => c.kind === "audio" || c.hasAudio)
    .map(
      ({
        id,
        start,
        duration,
        mediaStart,
        link,
        fx,
        transitionIn,
        transitionOut,
        enabled,
      }) => ({
        id,
        start,
        duration,
        mediaStart,
        link,
        fx,
        transitionIn,
        transitionOut,
        enabled,
      }),
    );
const audioTags = (html: string) => html.match(/<audio[^>]*>/g);
/** The camera's position, scale and crop on every frame, as the saved file's Hold keyframes draw it. */
const layoutKeys = (t: Timeline) => {
  const { position, scale, crop } = cam(t).keyframes ?? {};
  return Array.from({ length: cam(t).duration }, (_, f) =>
    [position, scale, crop].map(
      (keys) => keys?.findLast((k) => k.frame <= f)?.value,
    ),
  );
};

/** Early versions saved the automatic framing in the picture without setting a head box. */
function legacyCamera(
  base: ReturnType<typeof setup>,
  from: number,
  to: number,
) {
  const src = "camera.mp4";
  const camera = {
    ...base.timeline.sources![src]!,
    size: { width: 2560, height: 1440 },
  };
  const sources = { ...base.timeline.sources, [src]: camera };
  const close = save(
    base.html,
    {
      ...base.timeline,
      sources: { ...sources, [src]: { ...camera, head: DEFAULT_HEAD } },
    },
    [{ type: "setScene", from, to, scene: "camera" }],
  );
  return {
    html: close.html,
    timeline: { ...close.timeline, sources },
    camera,
    sources,
  };
}

test("older Camera close-ups survive unrelated edits until Head box is reset", async () => {
  const base = setup();
  const src = "camera.mp4";
  for (const to of [180, 90]) {
    const close = legacyCamera(base, 0, to);
    const { sources, camera } = close;
    const old = settingsOf(close.timeline);
    const loaded = parseComposition(close.html, old, { mediaLengths });
    expect(settingsOf(loaded.timeline)).toEqual(old);
    expect(
      (await lintEdit(close.html, "index.html", old)).map((f) => f.code),
    ).not.toContain("scene_head_cropped");
    const saved = save(loaded.html, loaded.timeline, [
      { type: "setClip", clipId: "voice", volume: 0.5 },
    ]);
    const shot = (t: Timeline) => {
      const clip = cam(t);
      expect(sceneAt(clip, 0)).toBe("camera");
      return clip.sceneSteps
        ? sceneRuns(t, frameSize)(clip)[0]!.placement
        : clip;
    };
    expect(shot(saved.timeline)).toMatchObject({ scaleX: 1.3333, y: 108 });
    const wide = save(saved.html, saved.timeline, [
      { type: "setSource", src, head: null },
    ]);
    expect(shot(wide.timeline)).toMatchObject({
      scaleX: null,
      y: null,
      crop: null,
    });
    if (to === 90) {
      expect(sceneAt(cam(wide.timeline), 90)).toBe("side");
      const split = save(saved.html, saved.timeline, [
        { type: "split", at: 90 },
      ]);
      expect(cam(split.timeline).scaleX).toBe(1.3333);
      expect(
        split.timeline.clips.find(
          (c) => c.src === src && c.start === 90 && c.kind === "video",
        )?.scene,
      ).toBe("side");
      const released = save(saved.html, saved.timeline, [
        { type: "setSource", src, role: null },
      ]);
      expect(cam(released.timeline).keyframes?.scale?.[0]?.value.x).toBe(
        1.3333,
      );
    } else {
      const unmeasured = {
        ...old,
        sources: { ...sources, [src]: { role: "camera" as const } },
      };
      const mediaSizes = new Map([[src, camera.size]]);
      const older = parseComposition(close.html, unmeasured, {
        mediaLengths,
        mediaSizes,
      });
      const changed = applyAll(
        older.timeline,
        [
          CommandSchema.parse({
            type: "setClip",
            clipId: "voice",
            volume: 0.5,
          }),
        ],
        { mediaSizes, frameSize, mediaLengths },
      );
      expect(cam(changed).scaleX).toBe(1.3333);
    }
  }
});

test("restoring an old close-up leaves wide shots from the same file and the source settings alone", async () => {
  const base = setup();
  const close = legacyCamera(base, 0, 180);
  const settings = settingsOf(close.timeline);
  for (const to of [90, 180]) {
    const wide = save(base.html, close.timeline, [
      { type: "setScene", from: 0, to, scene: "camera" },
    ]);
    const original = close.html.match(/<video id="cam"[^>]*><\/video>/)![0];
    const restored = original
      .replace('id="cam"', 'id="legacy"')
      .replace('data-start="0"', 'data-start="6"')
      .replace('data-link="take"', 'data-link="other"');
    const html = wide.html.replace("</main>", restored + "</main>");
    const { html: written, timeline: after } = save(html, close.timeline, [
      { type: "setClip", clipId: "voice", volume: 0.5 },
    ]);
    expect(after.clips.find((c) => c.id === "legacy")).toMatchObject({
      scaleX: 1.3333,
      y: 108,
    });
    expect(sceneAt(cam(after), 0)).toBe("camera");
    expect(
      sceneRuns(after, frameSize)(cam(after))[0]!.placement.scaleX,
    ).toBeNull();
    expect(settingsOf(after)).toEqual(settings);
    expect(
      (await lintEdit(written, "index.html", settingsOf(after))).map(
        (f) => f.code,
      ),
    ).not.toContain("scene_head_cropped");
  }
});

for (const [position, from, to, at] of [
  ["before", 0, 90, 120],
  ["after", 90, 180, 60],
] as const) {
  test(`rejoin an older Camera shot ${position} a split in Side by side`, () => {
    const original = legacyCamera(setup(true), from, to);
    const split = save(original.html, original.timeline, [
      { type: "split", at },
    ]);
    const right = split.timeline.clips.find(
      (c) => c.src === "camera.mp4" && c.start === at,
    )!;
    const joined = save(split.html, split.timeline, [
      { type: "join", from: "cam", to: right.id },
    ]);
    const shots = sceneRuns(joined.timeline, frameSize)(cam(joined.timeline));
    expect(shots.map((s) => s.frame)).toEqual([0, 90]);
    expect(shots.find((s) => s.frame === from)!.placement.scaleX).toBe(1.3333);
  });
}

test("a ripple trim restores the old close-up across a cut inside Side by side", () => {
  const original = legacyCamera(setup(true), 0, 60);
  const html = original.html.replace(
    "</main>",
    `<audio id="bed" src="bed.wav" data-track-index="2" data-start="0" data-duration="3"></audio>
<audio id="vo" src="voice.wav" data-track-index="3" data-start="0" data-duration="${80 / 30}"></audio>
<audio id="tail" src="voice.wav" data-track-index="3" data-start="${80 / 30}" data-media-start="3" data-duration="3"></audio></main>`,
  );
  const held = save(html, original.timeline, [
    { type: "setScene", from: 120, to: 180, scene: "inset" },
  ]);
  const trim = (to: number) => ({
    type: "trim" as const,
    clipId: "bed",
    edge: "end" as const,
    ripple: true,
    to,
  });
  const cut = save(held.html, held.timeline, [trim(70)]);
  const restored = save(cut.html, cut.timeline, [trim(90)]);
  expect(cam(restored.timeline).duration).toBe(180);
  expect(cam(restored.timeline).sceneSteps).toEqual(
    cam(held.timeline).sceneSteps,
  );
  expect(
    sceneRuns(restored.timeline, frameSize)(cam(restored.timeline))[0]!
      .placement.scaleX,
  ).toBe(1.3333);

  // A cut word makes the voice restore ten frames from each side in separate steps.
  const scripted = run(
    { ...held.timeline, cutWords: { "voice.wav": [[80 / 30, 3]] } },
    [trim(70)],
  );
  const back = run(scripted, [trim(90)]);
  expect(
    back.clips
      .filter((c) => c.kind === "video")
      .map((c) => [c.start, c.duration]),
  ).toEqual([
    [0, 180],
    [0, 180],
  ]);
  expect(cam(back).sceneSteps).toEqual(cam(held.timeline).sceneSteps);
});

for (const [edge, close, at, wide, to] of [
  ["start", 90, 60, 0, 30],
  ["end", 0, 120, 150, 150],
] as const) {
  test(`Join protects wide Camera shots trimmed off the ${edge}`, () => {
    const original = legacyCamera(setup(true), close, close + 90);
    const split = save(original.html, original.timeline, [
      { type: "split", at },
    ]);
    const right = split.timeline.clips.find(
      (c) => c.src === "camera.mp4" && c.start === at,
    )!;
    const changed = save(split.html, split.timeline, [
      { type: "setScene", from: wide, to: wide + 30, scene: "camera" },
    ]);
    const trimmed = save(changed.html, changed.timeline, [
      { type: "trim", clipId: edge === "start" ? "cam" : right.id, edge, to },
    ]);
    expect(() =>
      run(trimmed.timeline, [{ type: "join", from: "cam", to: right.id }]),
    ).toThrow(/framing differs/);
  });
}

test("joining an older close-up to a new wide Camera shot cannot silently zoom the wide shot", () => {
  const original = legacyCamera(setup(true), 0, 90);
  const split = save(original.html, original.timeline, [
    { type: "split", at: 120 },
  ]);
  const right = split.timeline.clips.find(
    (c) => c.src === "camera.mp4" && c.start === 120,
  )!;
  const wide = save(split.html, split.timeline, [
    { type: "setScene", from: 120, to: 180, scene: "camera" },
  ]);
  expect(() =>
    run(wide.timeline, [{ type: "join", from: "cam", to: right.id }]),
  ).toThrow(/framing differs/);
});

test("a scene three frames before a dissolve changes no sound, FX, link or transition", () => {
  const base = setup();
  expect(base.html).not.toContain("data-cutroom-scene-steps");
  for (const from of [0, 90, 177]) {
    const after = save(base.html, base.timeline, [
      { type: "setScene", from, to: 180, scene: "inset" },
    ]);
    expect(sound(after.timeline)).toEqual(sound(base.timeline));
    expect(audioTags(after.html)).toEqual(audioTags(base.html));
    expect(after.timeline.clips).toHaveLength(base.timeline.clips.length);
    expect(sceneAt(cam(after.timeline), from)).toBe("inset");
    if (from) expect(sceneAt(cam(after.timeline), from - 1)).toBe("side");
  }
  const once = save(base.html, base.timeline, [
    { type: "setScene", from: 0, to: 180, scene: "inset" },
  ]);
  expect(once.html).not.toContain("data-cutroom-scene-steps");
});

test("E at a switch is still a real linked cut, and only the right piece holds later changes", () => {
  const base = setup();
  const mixed = save(base.html, base.timeline, [
    { type: "setScene", from: 90, to: 93, scene: "screen" },
    { type: "setScene", from: 177, to: 180, scene: "inset" },
  ]);
  const cut = save(mixed.html, mixed.timeline, [
    { type: "split", at: 177, clipIds: ["cam"] },
  ]);
  const pictures = cut.timeline.clips.filter((c) => c.kind === "video");
  expect(pictures).toHaveLength(4);
  expect(
    cut.timeline.clips.filter((c) => c.kind === "audio" && c.start === 177),
  ).toHaveLength(1);
  const right = pictures.find((c) => c.id !== "cam" && c.track === 1)!;
  expect(right.scene).toBe("inset");
  expect(right.sceneSteps).toBeUndefined();
  expect(cam(cut.timeline).sceneSteps!.every((s) => s.frame < 177)).toBe(true);
});

test("a linked move and back treats sound exactly as it does without a layout, and keeps the holds", () => {
  const base = setup();
  const mixed = save(base.html, base.timeline, [
    { type: "setScene", from: 90, to: 93, scene: "screen" },
  ]);
  const moved = (from: ReturnType<typeof save>) => {
    const there = save(from.html, from.timeline, [
      { type: "move", clipIds: ["cam"], by: 5 },
    ]);
    return save(there.html, there.timeline, [
      { type: "move", clipIds: ["cam"], by: -5 },
    ]);
  };
  const back = moved(mixed);
  // The move overwrites five frames of the following voice either way; that is the move, not the layout.
  expect(sound(back.timeline)).toEqual(sound(moved(base).timeline));
  expect(back.timeline.clips.map((c) => c.sceneSteps)).toEqual(
    mixed.timeline.clips.map((c) => c.sceneSteps),
  );
});

test("clearing part of a layout freezes that interval and leaves the ranges either side alone", () => {
  const base = setup();
  const mixed = save(base.html, base.timeline, [
    { type: "setScene", from: 90, to: 120, scene: "inset" },
    { type: "setScene", from: 120, to: 150, scene: "screen" },
  ]);
  const runs = (t: Timeline) => sceneRuns(t, frameSize)(cam(t));
  const before = runs(mixed.timeline);
  const cleared = save(mixed.html, mixed.timeline, [
    { type: "setScene", from: 100, to: 130, scene: null },
  ]);
  const after = runs(cleared.timeline);
  const at = (r: typeof after, f: number) => r.findLast((s) => s.frame <= f)!;
  for (const f of [0, 89, 90, 99, 100, 119, 120, 129, 130, 149, 150, 179])
    expect(at(after, f).placement).toEqual(at(before, f).placement);
  expect(typeof at(after, 110).value).toBe("object");
  expect(at(after, 99).value).toBe("inset");
  expect(at(after, 130).value).toBe("screen");
  expect(sound(cleared.timeline)).toEqual(sound(base.timeline));
  expect(cam(cleared.timeline).opacity).toBe(cam(base.timeline).opacity);
  // Clearing the role keeps the picture as the same Hold keyframes, now the clip's own.
  const removed = save(cleared.html, cleared.timeline, [
    { type: "setSource", src: "camera.mp4", role: null },
  ]);
  expect(cam(removed.timeline).sceneSteps).toBeUndefined();
  expect(layoutKeys(removed.timeline)).toEqual(
    layoutKeys(storedTimeline(cleared.timeline, frameSize)),
  );
});

test("a whole-clip Screen keeps the camera's embedded sound playing and hides it by clipping", () => {
  const base = setup(true);
  expect(cam(base.timeline).hasAudio).toBe(true);
  const screen = save(base.html, base.timeline, [
    { type: "setScene", from: 0, to: 180, scene: "screen" },
  ]);
  const camera = cam(screen.timeline);
  expect(camera.enabled).toBe(true);
  expect(screen.html).not.toMatch(/<video id="cam"[^>]*\smuted/);
  expect(screen.html).toContain("crop 0 1080 0 0 0 hold");
  const back = save(screen.html, screen.timeline, [
    { type: "setScene", from: 0, to: 180, scene: "side" },
  ]);
  expect(cam(back.timeline).enabled).toBe(true);
});

test("a layout whose keyframes were changed elsewhere reads as the motion it shows, and editing it drops the label", () => {
  const base = setup();
  const mixed = save(base.html, base.timeline, [
    { type: "setScene", from: 90, to: 93, scene: "screen" },
  ]);
  for (const changed of [
    mixed.html.replace(
      /data-cutroom-scene-steps="[^"]*"/,
      'data-cutroom-scene-steps="nonsense"',
    ),
    mixed.html.replace(/(<video id="cam"[^>]*position 0 )640/, "$1600"),
  ]) {
    const parsed = parseComposition(changed, settingsOf(mixed.timeline), {
      mediaLengths,
    });
    const keyed = parsed.timeline.clips.find(
      (c) => c.id === (changed.includes('"nonsense"') ? "scr" : "cam"),
    )!;
    expect(keyed.sceneSteps).toBeUndefined();
    expect(keyed.keyframes?.position?.length).toBeGreaterThan(1);
    expect(() =>
      run(parsed.timeline, [
        { type: "setScene", from: 0, to: 180, scene: "inset" },
      ]),
    ).toThrow("has keyframed motion");
    const after = run(parsed.timeline, [
      { type: "setClip", clipId: keyed.id, opacity: 0.5 },
    ]);
    const written = patchComposition(parsed, after, new Map());
    const element = written.match(
      new RegExp(`<video id="${keyed.id}"[^>]*>`),
    )![0];
    expect(element).not.toContain("data-cutroom-scene-steps");
    expect(element).toContain(
      parsed.elements.get(keyed.id)!.attrs["data-cutroom-keyframes"],
    );
  }
});

test("a frame rate change keeps held layouts on the same moments", () => {
  const base = setup();
  const held = save(base.html, base.timeline, [
    { type: "setScene", from: 90, to: 93, scene: "inset" },
    { type: "setScene", from: 177, to: 180, scene: "inset" },
  ]);
  const parsed = parseComposition(held.html, settingsOf(held.timeline), {
    mediaLengths,
  });
  const { timeline } = planFormat(
    parsed,
    settingsOf(held.timeline),
    mediaLengths,
    {
      ...frameSize,
      fps: { num: 60, den: 1 },
    },
  );
  expect(
    [178, 179, 180, 185, 186, 200, 353, 354, 359].map((f) =>
      sceneAt(cam(timeline), f),
    ),
  ).toEqual([
    "side",
    "side",
    "inset",
    "inset",
    "side",
    "side",
    "side",
    "inset",
    "inset",
  ]);
});

test("a constant speed change shows each held layout and keyframe on the source frames it was set on", () => {
  const base = setup(true);
  const held = save(base.html, base.timeline, [
    { type: "setScene", from: 60, to: 120, scene: "inset" },
    {
      type: "setKeyframe",
      clipId: "cam",
      property: "opacity",
      frame: 40,
      value: 0.5,
    },
  ]);
  const fast = save(held.html, held.timeline, [
    { type: "setTiming", clipId: "cam", playbackRate: 2 },
  ]);
  for (const id of ["cam", "scr"]) {
    const clip = fast.timeline.clips.find((c) => c.id === id)!;
    expect([0, 29, 30, 59, 60, 89].map((f) => sceneAt(clip, f))).toEqual([
      "side",
      "side",
      "inset",
      "inset",
      "side",
      "side",
    ]);
  }
  const before = layoutKeys(storedTimeline(held.timeline, frameSize));
  const after = layoutKeys(storedTimeline(fast.timeline, frameSize));
  expect([0, 30, 59, 60].map((f) => after[f])).toEqual(
    [0, 60, 118, 120].map((f) => before[f]),
  );
  expect(cam(fast.timeline).keyframes?.opacity?.map((k) => k.frame)).toEqual([
    20,
  ]);
  // At 3x frame 20 shows source frame 60 and frame 21 shows 63, so 61 is never shown.
  for (const [from, shown] of [
    [60, "inset"],
    [61, "side"],
  ] as const) {
    const one = save(base.html, base.timeline, [
      { type: "setScene", from, to: from + 1, scene: "inset" },
    ]);
    const third = save(one.html, one.timeline, [
      { type: "setTiming", clipId: "cam", playbackRate: 3 },
    ]);
    expect([19, 20, 21].map((f) => sceneAt(cam(third.timeline), f))).toEqual([
      "side",
      shown,
      "side",
    ]);
  }
});

test("a speed ramp shows each held layout on the source frames it was set on", () => {
  const base = setup(true);
  const held = save(base.html, base.timeline, [
    { type: "setScene", from: 60, to: 120, scene: "inset" },
  ]);
  const ramped = save(held.html, held.timeline, [
    {
      type: "setSpeed",
      clipId: "cam",
      points: [
        { frame: 0, speed: 2, ease: "hold" },
        { frame: 45, speed: 1 },
      ],
    },
  ]);
  for (const id of ["cam", "scr"]) {
    const clip = ramped.timeline.clips.find((c) => c.id === id)!;
    // Source frame 60 plays at 30, and 120 at 75: 90 frames by 45, then 30 more.
    expect([0, 29, 30, 74, 75, 89].map((f) => sceneAt(clip, f))).toEqual([
      "side",
      "side",
      "inset",
      "inset",
      "side",
      "side",
    ]);
  }
});

test("a title or zoom inserted into a held take keeps later edits possible and the zoom drawn", () => {
  const base = setup();
  const titled = save(base.html, base.timeline, [
    { type: "setScene", from: 90, to: 93, scene: "inset" },
    {
      type: "insert",
      track: 3,
      at: 200,
      clip: { kind: "title", id: "hello", text: "Hello", duration: 60 },
    },
  ]);
  const zoomed = save(titled.html, titled.timeline, [
    {
      type: "insert",
      track: 4,
      at: 60,
      clip: {
        kind: "adjustment",
        id: "zoom",
        duration: 60,
        region: {
          effect: "zoom",
          box: { x: 0.5, y: 0, width: 0.5, height: 0.5 },
        },
      },
    },
  ]);
  const later = save(zoomed.html, zoomed.timeline, [
    { type: "setClip", clipId: "voice", volume: 0.5 },
    { type: "setScene", from: 100, to: 101, scene: "screen" },
    { type: "remove", clipIds: ["hello"] },
  ]);
  expect(cam(later.timeline).sceneSteps?.length).toBeGreaterThan(1);
  expect(later.html).toContain('[id="cam"]{--cutroom-zoom:');
});

test("a format change to a new size draws held layouts for that size", () => {
  const base = setup();
  const held = save(base.html, base.timeline, [
    { type: "setScene", from: 90, to: 93, scene: "inset" },
  ]);
  const parsed = parseComposition(held.html, settingsOf(held.timeline), {
    mediaLengths,
  });
  const format = { width: 1280, height: 720, fps: { num: 60, den: 1 } };
  const { timeline } = planFormat(
    parsed,
    settingsOf(held.timeline),
    mediaLengths,
    format,
  );
  const written = patchComposition(
    parsed,
    { ...timeline, fps: format.fps },
    new Map(),
    new Map(),
    new Map(),
    new Map(),
    format,
  );
  const reread = parseComposition(written, settingsOf(timeline), {
    mediaLengths,
  });
  const runs = sceneRuns(reread.timeline, { width: 1280, height: 720 });
  const inset = runs(cam(reread.timeline)).find((r) => r.frame === 180)!;
  expect(written).toContain(
    `translate:${inset.placement.x ?? 0}px ${inset.placement.y ?? 0}px`,
  );
});

test("a held take keeps editing after a title in a project font comes and goes", () => {
  const base = setup();
  const fonted = base.html.replace(
    "</head>",
    '<style data-cutroom-fonts>\n@font-face{font-family:"Brand";src:url("assets/fonts/brand.woff2")}\n</style></head>',
  );
  const parsed = parseComposition(fonted, settingsOf(base.timeline), {
    mediaLengths,
  });
  const held = save(fonted, parsed.timeline, [
    { type: "setScene", from: 90, to: 93, scene: "inset" },
    {
      type: "insert",
      track: 3,
      at: 200,
      clip: {
        kind: "title",
        id: "hello",
        text: "Hello",
        duration: 60,
        title: { font: "Brand" },
      },
    },
  ]);
  const removed = save(held.html, held.timeline, [
    { type: "remove", clipIds: ["hello"] },
  ]);
  const later = save(removed.html, removed.timeline, [
    { type: "setScene", from: 100, to: 101, scene: "screen" },
  ]);
  expect(later.html).toContain('[data-title-font="Brand"]');
  expect(cam(later.timeline).sceneSteps?.length).toBeGreaterThan(3);
});

test("more layout changes than a clip's keyframes can hold are refused before writing", () => {
  const long = takeHtml().replaceAll('data-duration="6"', 'data-duration="70"');
  const parsed = parseComposition(long, emptyTimelineSettings(), {
    mediaLengths: new Map([
      ["camera.mp4", 80],
      ["screen.mp4", 80],
    ]),
  });
  const held = run(parsed.timeline, [
    ...(["camera", "screen"] as const).map((role) => ({
      type: "setSource" as const,
      src: `${role}.mp4`,
      role,
      take: { id: "demo", offset: 0 },
    })),
    ...Array.from({ length: 501 }, (_, i) => ({
      type: "setScene" as const,
      from: 2 * i + 1,
      to: 2 * i + 2,
      scene: "inset" as const,
    })),
  ]);
  expect(cam(held).sceneSteps!.length).toBeGreaterThan(1_000);
  expect(() => patchComposition(parsed, held, origins)).toThrow(
    "a clip holds at most 1,000 changes",
  );
});

test("held layout changes export from the sources, one placement per interval, and other motion stays in the browser", () => {
  const { html, timeline } = setup();
  const held = save(html, timeline, [
    { type: "setScene", from: 90, to: 120, scene: "inset" },
    { type: "setScene", from: 150, to: 165, scene: "screen" },
  ]);
  const take = { start: 0, end: 180 };
  const fps = { num: 30, den: 1 };
  const black = (html: string) =>
    html.replace("<head>", "<head><style>body { background: #000 }</style>");
  const plan = planDirectExport(
    black(held.html),
    fps,
    take,
    undefined,
    undefined,
    layouts(held.timeline),
  );
  if ("reason" in plan) throw new Error(plan.reason);
  expect(
    plan.segments.map((segment) => [
      segment.start,
      segment.end,
      segment.kind === "source" ? segment.src : segment.reason,
      segment.kind === "source" ? (segment.under?.length ?? 0) : 0,
    ]),
  ).toEqual([
    [0, 90, "camera.mp4", 1],
    [90, 120, "camera.mp4", 1],
    [120, 150, "camera.mp4", 1],
    [150, 165, "screen.mp4", 0],
    [165, 180, "camera.mp4", 1],
  ]);
  // Keyframes whose layout was not read back as held, such as a label left behind by another
  // writer, are motion like any other.
  expect(planDirectExport(black(held.html), fps, take)).toMatchObject({
    reason: 'The motion on "scr" needs the browser',
  });
  const eased = save(held.html, held.timeline, [
    {
      type: "setKeyframe",
      clipId: "cam",
      property: "opacity",
      frame: 0,
      value: 1,
    },
    {
      type: "setKeyframe",
      clipId: "cam",
      property: "opacity",
      frame: 30,
      value: 0.5,
    },
  ]);
  expect(
    planDirectExport(
      black(eased.html),
      fps,
      take,
      undefined,
      undefined,
      layouts(eased.timeline),
    ),
  ).toMatchObject({ reason: 'The motion on "cam" needs the browser' });
});

test("the footage pipeline draws the saved crop when a Side inset was edited in source", () => {
  const { html, timeline } = setup();
  const edited = html.replace("0px 640px)", "0px 650px)");
  const saved = parseComposition(edited, settingsOf(timeline), {
    mediaLengths,
  });
  const plan = planPreviewPipeline(edited, timeline.fps);
  if ("reason" in plan) throw new Error(plan.reason);
  expect(cam(saved.timeline)).toMatchObject({
    scene: "side",
    crop: { left: 650 },
  });
  const shown = visibleAt(saved.timeline, plan, 30);
  expect(shown?.find(({ clip }) => clip.id === "cam")?.clip.crop).toEqual(
    cam(saved.timeline).crop,
  );
});

test("a Camera switch still needs the linked Screen copy before and after save", () => {
  const { html, timeline } = setup();
  const before = save(html, timeline, [
    { type: "setScene", from: 0, to: 120, scene: "screen" },
  ]);
  const edit: CommandInput[] = [
    { type: "setScene", from: 60, to: 120, scene: "camera" },
  ];
  const optimistic = run(before.timeline, edit);
  const saved = save(before.html, before.timeline, edit);
  for (const [view, page] of [
    [optimistic, before],
    [saved.timeline, saved],
  ] as const) {
    const plan = planPreviewPipeline(
      page.html,
      view.fps,
      undefined,
      undefined,
      layouts(page.timeline),
    );
    if ("reason" in plan) throw new Error(plan.reason);
    const layers = visibleAt(view, plan, 90)!;
    expect(layers.map(({ clip }) => clip.id)).toEqual(["cam"]);
    const pending = new Set(["screen.mp4", "other.mp4"]);
    const waiting = () =>
      waitingForAngle(view, 90, layers, (src) => pending.has(src));
    expect(waiting()).toBe(true);
    pending.delete("screen.mp4");
    expect(waiting()).toBe(false);
  }
});

test("the footage pipeline draws a held layout, each interval placed as its scene places a whole clip", () => {
  const { html, timeline } = setup();
  const held = save(html, timeline, [
    { type: "setScene", from: 90, to: 120, scene: "inset" },
    { type: "setScene", from: 150, to: 165, scene: "screen" },
  ]);
  const inset = save(html, timeline, [
    { type: "setScene", from: 0, to: 180, scene: "inset" },
  ]);
  const fps = { num: 30, den: 1 };
  const plan = planPreviewPipeline(
    held.html,
    fps,
    undefined,
    undefined,
    layouts(held.timeline),
  );
  if ("reason" in plan) throw new Error(plan.reason);
  expect(Object.keys(plan.drawable).toSorted()).toEqual(["cam", "scr"]);
  const placement = ({
    x,
    y,
    scaleX,
    scaleY,
    crop,
  }: Timeline["clips"][number]) => ({
    x,
    y,
    scaleX,
    scaleY,
    crop,
  });
  const shown = (frame: number) =>
    visibleAt(held.timeline, plan, frame)!.map(({ clip }) => ({
      id: clip.id,
      ...placement(clip),
    }));
  expect(shown(100)).toEqual(
    ["scr", "cam"].map((id) => ({
      id,
      ...placement(inset.timeline.clips.find((clip) => clip.id === id)!),
    })),
  );
  // The hidden camera draws nothing while Screen shows, then comes back.
  expect(shown(150).map(({ id }) => id)).toEqual(["scr"]);
  expect(shown(165).map(({ id }) => id)).toEqual(["scr", "cam"]);
  // Keyframes not read back as a held layout, or the user's own motion, stay with HyperFrames.
  expect(planPreviewPipeline(held.html, fps)).toMatchObject({
    hyperframes: { scr: "the motion on scr needs HyperFrames" },
  });
  const faded = save(held.html, held.timeline, [
    {
      type: "setKeyframe",
      clipId: "cam",
      property: "opacity",
      frame: 0,
      value: 1,
    },
    {
      type: "setKeyframe",
      clipId: "cam",
      property: "opacity",
      frame: 30,
      value: 0.5,
    },
  ]);
  const fadedPlan = planPreviewPipeline(
    faded.html,
    fps,
    undefined,
    undefined,
    layouts(faded.timeline),
  );
  expect(
    "reason" in fadedPlan || !Object.hasOwn(fadedPlan.drawable, "cam"),
  ).toBe(true);
});

test("a layout change on angles saved without sizes records the measured sizes it is placed for", () => {
  const { html, timeline } = setup();
  const unsized = {
    ...timeline,
    sources: Object.fromEntries(
      Object.entries(timeline.sources!).map(([src, { size: _, ...rest }]) => [
        src,
        rest,
      ]),
    ),
  };
  const held = save(html, unsized, [
    { type: "setScene", from: 90, to: 120, scene: "inset" },
  ]);
  expect(cam(held.timeline).sceneSteps?.map(({ value }) => value)).toEqual([
    "side",
    "inset",
    "side",
  ]);
  expect(held.timeline.sources!["screen.mp4"]!.size).toEqual({
    width: 1280,
    height: 720,
  });
});

test("a piece with a picture dissolve still takes a layout change partway through", () => {
  const { html, timeline } = setup();
  const cut = save(html, timeline, [
    { type: "split", at: 90, clipIds: ["cam", "scr", "voice"] },
  ]);
  const [left, right] = cut.timeline.clips
    .filter((c) => c.kind === "video" && c.src === "camera.mp4")
    .toSorted((a, b) => a.start - b.start);
  const dissolved = save(cut.html, cut.timeline, [
    {
      type: "setTransitions",
      cuts: [
        {
          from: left!.id,
          to: right!.id,
          transition: { kind: "dissolve", duration: 10, alignment: "center" },
        },
      ],
    },
  ]);
  const held = save(dissolved.html, dissolved.timeline, [
    { type: "setScene", from: 30, to: 60, scene: "inset" },
  ]);
  expect(cam(held.timeline).sceneSteps?.map(({ value }) => value)).toEqual([
    "side",
    "inset",
    "side",
  ]);
  expect(cam(held.timeline).transitionOut).toEqual(
    cam(dissolved.timeline).transitionOut,
  );
  expect(cam(held.timeline).transitionOut?.kind).toBe("dissolve");
  // The piece with the layout change still fades at the cut when it exports from the sources.
  const fades = (saved: typeof held) => {
    const plan = planDirectExport(
      saved.html.replace(
        "<head>",
        "<head><style>body { background: #000 }</style>",
      ),
      { num: 30, den: 1 },
      { start: 0, end: 180 },
      undefined,
      undefined,
      layouts(saved.timeline),
    );
    if ("reason" in plan) throw new Error(plan.reason);
    return plan.segments.flatMap((run) => {
      const fade =
        run.kind === "capture"
          ? run.reason
          : [run, ...(run.under ?? [])].find(({ dissolve }) => dissolve)
              ?.dissolve;
      return fade ? [{ start: run.start, end: run.end, fade }] : [];
    });
  };
  const fade = { start: 85, frames: 10, edge: "in" as const };
  expect(fades(dissolved)).toEqual([
    { start: 85, end: 90, fade },
    { start: 90, end: 95, fade },
  ]);
  expect(fades(held)).toEqual(fades(dissolved));
  const later = save(dissolved.html, dissolved.timeline, [
    { type: "setScene", from: 120, to: 150, scene: "inset" },
  ]);
  expect(fades(later)).toEqual(fades(dissolved));
});

test("a layout released to None everywhere, or by clearing the role, takes the next manual move", () => {
  const base = setup(true);
  const mixed = save(base.html, base.timeline, [
    { type: "setScene", from: 60, to: 90, scene: "inset" },
    { type: "setScene", from: 120, to: 150, scene: "screen" },
  ]);
  const shown = layoutKeys(storedTimeline(mixed.timeline, frameSize));
  expect(shown[0]!.every((value) => value !== undefined)).toBe(true);
  const nudge: CommandInput = {
    type: "setKeyframe",
    clipId: "cam",
    property: "position",
    frame: 100,
    value: { x: 12, y: -8 },
  };
  // While any stretch still has a scene, the scene places the clip.
  const partly = save(mixed.html, mixed.timeline, [
    { type: "setScene", from: 0, to: 100, scene: null },
  ]);
  expect(() => save(partly.html, partly.timeline, [nudge])).toThrow(
    "is placed by its scene",
  );
  // A whole-clip Screen released on a camera with its own sound stays hidden by cropping.
  const screen = save(base.html, base.timeline, [
    { type: "setScene", from: 0, to: 180, scene: "screen" },
  ]);
  const none = save(screen.html, screen.timeline, [
    { type: "setScene", from: 0, to: 180, scene: null },
  ]);
  expect(cam(none.timeline)).toMatchObject({
    enabled: true,
    crop: { top: 1080, right: 0, bottom: 0, left: 0 },
  });
  expect(cam(none.timeline).sceneSteps).toBeUndefined();
  expect(
    cam(
      save(none.html, none.timeline, [
        { type: "setClip", clipId: "cam", x: 40 },
      ]).timeline,
    ).x,
  ).toBe(40);
  for (const release of [
    { type: "setScene", from: 0, to: 180, scene: null },
    { type: "setSource", src: "camera.mp4", role: null },
  ] as CommandInput[]) {
    const released = save(mixed.html, mixed.timeline, [release]);
    const clip = cam(released.timeline);
    expect(clip.scene ?? clip.sceneSteps).toBeUndefined();
    expect(sound(released.timeline)).toEqual(sound(base.timeline));
    expect(layoutKeys(released.timeline)).toEqual(shown);
    const moved = save(released.html, released.timeline, [nudge]);
    expect(
      cam(moved.timeline).keyframes?.position?.find((k) => k.frame === 100)
        ?.value,
    ).toEqual({ x: 12, y: -8 });
  }
});

test("an angle left alone by trimming its partner shows full frame in the file and the preview alike", () => {
  const { html, timeline } = setup();
  const trimmed = save(html, timeline, [
    { type: "trim", clipId: "scr", edge: "end", to: 150, linked: false },
  ]);
  const stored = layoutKeys(storedTimeline(trimmed.timeline, frameSize));
  const side = save(html, timeline, []).timeline;
  const camera = save(html, timeline, [
    { type: "setScene", from: 0, to: 180, scene: "camera" },
  ]).timeline;
  const placed = ({
    x,
    y,
    scaleX,
    scaleY,
    crop,
  }: Timeline["clips"][number]) => [
    { x: x ?? 0, y: y ?? 0 },
    { x: scaleX ?? 1, y: scaleY ?? 1 },
    crop ?? { top: 0, right: 0, bottom: 0, left: 0 },
  ];
  expect(stored[149]).toEqual(placed(cam(side)));
  expect(stored[150]).toEqual(placed(cam(camera)));
  const plan = planPreviewPipeline(
    trimmed.html,
    { num: 30, den: 1 },
    undefined,
    undefined,
    layouts(trimmed.timeline),
  );
  if ("reason" in plan) throw new Error(plan.reason);
  const drawn = (f: number) =>
    placed(
      visibleAt(trimmed.timeline, plan, f)!.find((s) => s.clip.id === "cam")!
        .clip,
    );
  expect(stored[149]).toEqual(drawn(149));
  expect(stored[150]).toEqual(drawn(150));
  // Trimming the partner back hands the clip its plain scene again.
  const back = save(trimmed.html, trimmed.timeline, [
    { type: "trim", clipId: "scr", edge: "end", to: 180, linked: false },
  ]);
  expect(cam(back.timeline).scene).toBe("side");
  expect(cam(back.timeline).sceneSteps).toBeUndefined();
});

test("a layout that shows an angle hidden with its own sound mutes that sound and keeps its settings", () => {
  const html =
    page(`<video id="scr" muted data-cutroom-muted data-hidden data-cutroom-scene="camera" data-volume="0.5" data-fx-chain='{"version":1,"nodes":[{"type":"highpass","id":"n1","params":{"frequency":80,"q":0.707,"poles":"2"}}]}' src="screen.mp4" data-link="take" data-start="0" data-duration="6" data-track-index="0" ${fitted}></video>
<video id="cam" data-cutroom-scene="camera" src="camera.mp4" data-link="take" data-start="0" data-duration="6" data-track-index="1" ${fitted}></video>`);
  const base = save(
    html,
    parseComposition(html, emptyTimelineSettings(), { mediaLengths }).timeline,
    [
      ...(["camera", "screen"] as const).map((role) => ({
        type: "setSource" as const,
        src: `${role}.mp4`,
        role,
        take: { id: "demo", offset: 0 },
      })),
    ],
  );
  const screen = (t: Timeline) => t.clips.find((c) => c.id === "scr")!;
  expect(screen(base.timeline)).toMatchObject({
    enabled: false,
    hasAudio: true,
  });
  expect(screen(base.timeline).audioMuted).toBeUndefined();
  const switched = save(base.html, base.timeline, [
    { type: "setScene", from: 120, to: 180, scene: "screen" },
  ]);
  expect(screen(switched.timeline)).toMatchObject({
    enabled: true,
    hasAudio: true,
    audioMuted: true,
    volume: 0.5,
  });
  expect(screen(switched.timeline).fx).toEqual(screen(base.timeline).fx);
  const element = switched.html.match(/<video id="scr"[^>]*>/)![0];
  expect(element).not.toContain("data-hidden");
  expect(element).not.toContain("data-cutroom-muted");
  expect(element).toMatch(/\smuted[\s=]/);
  const stored = screen(storedTimeline(switched.timeline, frameSize));
  expect(
    [0, 150].map(
      (f) => stored.keyframes?.crop?.findLast((k) => k.frame <= f)?.value.top,
    ),
  ).toEqual([1080, 0]);
  const toggled = save(switched.html, switched.timeline, [
    { type: "setTrack", index: 0, muted: true },
    { type: "setTrack", index: 0, muted: false },
  ]);
  expect(screen(toggled.timeline).audioMuted).toBe(true);
  const unmuted = save(switched.html, switched.timeline, [
    { type: "setClip", clipId: "scr", audioMuted: false },
  ]);
  expect(screen(unmuted.timeline).audioMuted).toBeUndefined();
  expect(unmuted.html.match(/<video id="scr"[^>]*>/)![0]).not.toMatch(
    /\smuted[\s=]/,
  );
});

test("a crop edited in source on one shot survives switching another shot, and choosing its layout again restores the preset", () => {
  const base = setup();
  const cut = save(base.html, base.timeline, [
    { type: "split", at: 90, clipIds: ["cam", "scr", "voice"] },
  ]);
  const edited = cut.html.replace("0px 640px)", "0px 650px)");
  expect(edited).not.toBe(cut.html);
  const { timeline } = parseComposition(edited, settingsOf(cut.timeline), {
    mediaLengths,
  });
  const preset = cam(cut.timeline).crop;
  expect(cam(timeline)).toMatchObject({ scene: "side", crop: { left: 650 } });
  const switched = save(edited, timeline, [
    { type: "setScene", from: 90, to: 180, scene: "camera" },
  ]);
  expect(cam(switched.timeline)).toEqual(cam(timeline));
  expect(switched.html).toContain("0px 650px)");
  const right = switched.timeline.clips.find(
    (c) => c.track === 1 && c.start === 90,
  )!;
  expect(right.scene).toBe("camera");
  const reset = save(switched.html, switched.timeline, [
    { type: "setScene", from: 0, to: 90, scene: "side" },
  ]);
  expect(cam(reset.timeline).crop).toEqual(preset);
});

test("only a crop edited in source survives another edit; other placement written outside the scene is placed again", () => {
  const base = setup();
  const settings = settingsOf(base.timeline);
  const read = (html: string, from = settings) =>
    parseComposition(html, from, { mediaLengths }).timeline;
  const other: CommandInput = { type: "setClip", clipId: "voice", volume: 0.5 };
  const placement = ({ enabled, x, y, scaleX, scaleY, crop }: Clip) => ({
    enabled,
    x,
    y,
    scaleX,
    scaleY,
    crop,
  });
  const placedAs = (edited: Timeline, commands: CommandInput[]) =>
    placement(cam(run(edited, commands)));

  const withoutScreen = read(
    base.html.replace(/<video id="scr"[^>]*><\/video>\n?/, ""),
  );
  expect(cam(withoutScreen).x).toBe(640);
  expect(placedAs(withoutScreen, [other])).toEqual(
    placedAs(withoutScreen, [
      { type: "setScene", from: 0, to: 180, scene: "side" },
    ]),
  );

  const head = { x: 0.05, y: 0.05, width: 0.2, height: 0.3 };
  const newHead = read(base.html, {
    ...settings,
    sources: {
      ...settings.sources,
      "camera.mp4": { ...settings.sources!["camera.mp4"]!, head },
    },
  });
  expect(placedAs(newHead, [other])).toEqual(
    placedAs(base.timeline, [{ type: "setSource", src: "camera.mp4", head }]),
  );

  const hidden = {
    ...base.timeline,
    clips: base.timeline.clips.map((c) =>
      c.id === "cam" ? { ...c, enabled: false } : c,
    ),
  };
  expect(placedAs(hidden, [other])).toEqual(placement(cam(base.timeline)));

  const onCamera = run(base.timeline, [
    { type: "setScene", from: 0, to: 180, scene: "camera" },
  ]);
  const shown = {
    ...onCamera,
    clips: onCamera.clips.map((c) =>
      c.id === "scr" ? { ...c, enabled: true } : c,
    ),
  };
  expect(run(shown, [other]).clips.find((c) => c.id === "scr")!.enabled).toBe(
    false,
  );
});

test("a project resized in source places every layout for the new size on the next edit", () => {
  const sizes = new Map([
    ["camera.mp4", { width: 1920, height: 1080 }],
    ["screen.mp4", { width: 1440, height: 1080 }],
  ]);
  const at =
    (frameSize: { width: number; height: number }) =>
    (timeline: Timeline, commands: CommandInput[]) =>
      applyAll(
        timeline,
        commands.map((c) => CommandSchema.parse(c)),
        {
          mediaLengths,
          frameSize,
          mediaSizes: sizes,
          newId: (b) => `${b}-${++ids}`,
          onCreate: (id, o) => origins.set(id, o),
        },
      );
  const big = takeHtml().replace(
    'data-width="1920" data-height="1080"',
    'data-width="3840" data-height="2160"',
  );
  for (const scene of ["camera", "screen", "side", "inset", "half"] as const) {
    const layout = (
      frame: { width: number; height: number },
      source: string,
    ) => {
      const parsed = parseComposition(source, emptyTimelineSettings(), {
        mediaLengths,
      });
      const placed = at(frame)(parsed.timeline, [
        ...(["camera", "screen"] as const).map((role) => ({
          type: "setSource" as const,
          src: `${role}.mp4`,
          role,
          take: { id: "demo", offset: 0 },
        })),
        { type: "setScene", from: 0, to: 180, scene },
      ]);
      return {
        html: patchComposition(parsed, placed, origins),
        timeline: placed,
      };
    };
    const large = layout({ width: 3840, height: 2160 }, big);
    const resized = parseComposition(
      large.html.replace(
        'data-width="3840" data-height="2160"',
        'data-width="1920" data-height="1080"',
      ),
      settingsOf(large.timeline),
      { mediaLengths },
    ).timeline;
    const small = { width: 1920, height: 1080 };
    const after = at(small)(resized, [
      { type: "setClip", clipId: "voice", volume: 0.5 },
    ]);
    const fresh = layout(small, takeHtml()).timeline;
    for (const id of ["cam", "scr"]) {
      const placement = (t: Timeline) => {
        const { enabled, x, y, scaleX, scaleY, crop } = t.clips.find(
          (c) => c.id === id,
        )!;
        return { enabled, x, y, scaleX, scaleY, crop };
      };
      expect([scene, id, placement(after)]).toEqual([
        scene,
        id,
        placement(fresh),
      ]);
    }
  }
});
