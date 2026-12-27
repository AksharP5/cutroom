import { expect, test } from "bun:test";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { applyAll } from "../src/shared/timeline/apply";
import {
  CommandSchema,
  emptyTimelineSettings,
} from "../src/shared/timeline/schema";
import type { CommandInput, Timeline } from "../src/shared/timeline/schema";
import { newTrack } from "../src/shared/timeline/tracks";
import { exportResolve } from "../src/server/resolve/export";
import {
  layerHtml,
  layerProgress,
  layerTracks,
} from "../src/server/resolve/layers";
import { parseComposition } from "../src/server/timeline/composition";
import { projectFixture } from "./project-fixture";

const NTSC = { num: 30000, den: 1001 };

/** Footage on V1, a title on V2, a zoom and a blur layer on V3 and V4. */
function edit(): Timeline {
  const commands: CommandInput[] = [
    {
      type: "insert",
      track: 0,
      at: 0,
      clip: { id: "shot", kind: "video", src: "shot.mp4", duration: 90 },
    },
    {
      type: "insert",
      track: 1,
      at: 30,
      clip: { id: "hello", kind: "title", text: "Hello", duration: 30 },
    },
    {
      type: "insert",
      track: 1,
      at: 75,
      clip: { id: "bye", kind: "title", text: "Bye", duration: 10 },
    },
    {
      type: "insert",
      track: 2,
      at: 0,
      clip: {
        id: "zoom",
        kind: "adjustment",
        duration: 30,
        region: { effect: "zoom" },
      },
    },
    {
      type: "insert",
      track: 3,
      at: 60,
      clip: {
        id: "blur",
        kind: "adjustment",
        duration: 15,
        region: { effect: "blur" },
      },
    },
  ];
  return applyAll(
    {
      fps: NTSC,
      duration: 90,
      tracks: [0, 1, 2, 3].map((index) => newTrack(index, "video")),
      clips: [],
      markers: [],
      range: { in: null, out: null },
    },
    commands.map((command) => CommandSchema.parse(command)),
    { mediaLengths: new Map([["shot.mp4", 10]]) },
  );
}

test("each video track renders what Resolve can't open in one layer; zooms stay keyframes", () => {
  const layers = layerTracks(edit(), new Set(["shot"]));
  expect(
    layers.map(({ track, start, end, clips, flatten }) => ({
      track,
      start,
      end,
      clips: clips.map((clip) => clip.id),
      flatten,
    })),
  ).toEqual([
    { track: 1, start: 30, end: 85, clips: ["hello", "bye"], flatten: false },
    { track: 3, start: 60, end: 75, clips: ["blur"], flatten: true },
  ]);
});

test("titles minutes apart on one track render as separate layers", () => {
  const timeline = edit();
  const later = {
    ...timeline.clips.find((clip) => clip.id === "bye")!,
    id: "later",
    start: 30 * 60,
  };
  const layers = layerTracks(
    { ...timeline, clips: [...timeline.clips, later] },
    new Set(["shot"]),
  ).filter(({ flatten }) => !flatten);
  expect(
    layers.map(({ start, end, clips }) => ({
      start,
      end,
      clips: clips.map((clip) => clip.id),
    })),
  ).toEqual([
    { start: 30, end: 85, clips: ["hello", "bye"] },
    { start: 1800, end: 1810, clips: ["later"] },
  ]);
});

test("a long layer takes as much of the export's progress as the frames it draws", () => {
  const drawn = [300, 300, 2400];
  expect(layerProgress(drawn, 0, 0)).toBe(0);
  expect(layerProgress(drawn, 2, 0)).toBe(19);
  expect(layerProgress(drawn, 2, 50)).toBe(57);
  expect(layerProgress(drawn, 2, 100)).toBe(95);
});

test("a layer render shows only its own clips, silent, over a clear background", () => {
  const html = `<!doctype html><html><head><style>main{background:#000}</style></head><body>
<main data-composition-id='a"b' data-width="320" data-height="240" data-duration="3" style="background:#111">
<video id="shot" src="shot.mp4" data-start="0" data-duration="3" data-track-index="0"></video>
<div id="hello" class="clip" data-start="1" data-duration="1" data-track-index="1">Hello</div>
<div id="other" class="clip" data-start="0" data-duration="2" data-track-index="2">Other</div>
<audio id="music" src="music.wav" data-start="0" data-duration="3" data-track-index="3"></audio>
</main></body></html>`;
  const parsed = parseComposition(html, emptyTimelineSettings());
  const layer = layerTracks(parsed.timeline, new Set(["shot", "music"])).find(
    ({ track }) => track === 1,
  )!;
  const drawn = layerHtml(parsed, layer);
  const tag = (id: string) =>
    drawn.match(new RegExp(`<[a-z]+ id="${id}"[^>]*>`))![0];
  expect(tag("shot")).toContain("data-hidden");
  expect(tag("other")).toContain("data-hidden");
  expect(tag("hello")).not.toContain("data-hidden");
  expect(tag("music")).toContain("data-hidden");
  // The id is a CSS string, so its quote can't end the selector or the style element.
  expect(drawn).toContain(
    '<style>html,body,[data-composition-id="a\\22 b"]{background:transparent!important}</style></head>',
  );
});

test("a title on a graded adjustment's track keeps transparency", () => {
  const parsed = parseComposition(
    `<!doctype html><html><head></head><body>
<main data-composition-id="main" data-width="320" data-height="240" data-duration="3">
  <video id="shot" src="shot.mp4" data-start="0" data-duration="3" data-track-index="0"></video>
  <div id="look" class="clip" data-cutroom-adjustment data-start="0" data-duration="1" data-track-index="1" data-color-grading='{"adjust":{"exposure":-1}}'></div>
  <div id="title" class="clip" data-start="1" data-duration="2" data-track-index="1">Title</div>
</main></body></html>`,
    emptyTimelineSettings(),
  );
  const [look, title] = layerTracks(parsed.timeline, new Set(["shot"]));
  expect(look?.clips.map(({ id }) => id)).toEqual(["look"]);
  expect(look?.flatten).toBe(true);
  expect(title?.clips.map(({ id }) => id)).toEqual(["title"]);
  expect(title?.flatten).toBe(false);
  const grade = layerHtml(parsed, look!);
  const lettering = layerHtml(parsed, title!);
  expect(grade).toMatch(/id="title"[^>]+data-hidden/);
  expect(lettering).toMatch(/id="shot"[^>]+data-hidden/);
  expect(lettering).toMatch(/id="look"[^>]+data-hidden/);
  expect(lettering).toContain("background:transparent!important");
});

test("a layer render leaves out the timeline's look, which Resolve grades itself", () => {
  const html = `<!doctype html><html><head></head><body>
<main data-composition-id="main" data-width="320" data-height="240" data-duration="3">
  <video id="shot" src="shot.mp4" data-start="0" data-duration="3" data-track-index="0"></video>
  <div id="title" class="clip" data-start="1" data-duration="2" data-track-index="1">Title</div>
  <div id="cutroom-look" data-cutroom-adjustment data-cutroom-look data-start="0" data-duration="3" data-track-index="2" data-color-grading='{"adjust":{"exposure":-1}}'></div>
</main></body></html>`;
  const parsed = parseComposition(html, emptyTimelineSettings());
  expect(parsed.timeline.look).toEqual({ adjust: { exposure: -1 } });
  const [title] = layerTracks(parsed.timeline, new Set(["shot"]));
  const drawn = layerHtml(parsed, title!);
  expect(drawn).toMatch(/id="title"(?![^>]*data-hidden)/);
  // Nothing in the render grades the title.
  expect(drawn).not.toContain("data-cutroom-look");
  expect(drawn).not.toContain("data-color-grading");
});

test.skipIf(!Bun.which("ffmpeg"))(
  "layer clips are cuts of their track's render",
  async () => {
    const f = await projectFixture();
    try {
      const project = await f.store.create({
        name: "Layers",
        width: 320,
        height: 240,
        duration: 3,
      });
      const run = async (args: string[]) => {
        const child = Bun.spawn(args, { stderr: "pipe" });
        if ((await child.exited) !== 0)
          throw new Error(await new Response(child.stderr).text());
      };
      await run([
        "ffmpeg",
        "-v",
        "error",
        "-nostdin",
        "-f",
        "lavfi",
        "-i",
        "color=c=red:s=320x240:r=30000/1001:d=4",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        join(project.path, "shot.mp4"),
      ]);
      // A title a minute after the others renders in a file of its own.
      const timeline = applyAll(edit(), [
        CommandSchema.parse({
          type: "insert",
          track: 1,
          at: 1800,
          clip: { id: "later", kind: "title", text: "Later", duration: 30 },
        }),
      ]);
      const rendered: { track: number; start: number; end: number }[] = [];
      const result = await exportResolve(
        {
          project,
          composition: "index.html",
          name: "Layers",
          timeline,
          size: { width: 320, height: 240 },
          images: new Map(),
        },
        {
          directory: f.directory,
          copyMedia: false,
          render: async (layer, output) => {
            rendered.push({
              track: layer.track,
              start: layer.start,
              end: layer.end,
            });
            const path = join(output.directory, output.filename);
            await run([
              "ffmpeg",
              "-v",
              "error",
              "-nostdin",
              "-f",
              "lavfi",
              "-i",
              `color=c=black@0:s=320x240:r=30000/1001:d=${((layer.end - layer.start) * 1001) / 30000},format=yuva444p10le`,
              "-c:v",
              "prores_ks",
              "-profile:v",
              "4444",
              path,
            ]);
            return path;
          },
        },
      );
      expect(rendered).toEqual([
        { track: 1, start: 30, end: 85 },
        { track: 1, start: 1800, end: 1830 },
        { track: 3, start: 60, end: 75 },
      ]);
      expect((await readdir(join(result.outputPath, "Layers"))).sort()).toEqual(
        ["V2-2.mov", "V2.mov", "V4.mov"],
      );
      const fcpxml = await readFile(result.timeline, "utf8");
      // "Bye" starts 45 frames into V2's render, at frame 75 on lane 1.
      expect(fcpxml).toMatch(
        /<video ref="r\d+" lane="1" name="Bye" offset="[^"]+" start="3003\/2000s"/,
      );
      expect(fcpxml).toMatch(
        /<video ref="r\d+" lane="3" name="[^"]*" offset="[^"]+" start="0s" duration="1001\/2000s"/,
      );
      const summary = await readFile(result.summary, "utf8");
      // One line per track, naming each of its files.
      expect(
        summary.match(/V2's titles, scenes and other clips/g),
      ).toHaveLength(1);
      expect(summary).toContain(
        "V2's titles, scenes and other clips Resolve can't open are rendered with transparency in Layers: V2.mov and V2-2.mov, one clip each.",
      );
      expect(summary).not.toContain("not carried: Resolve can't open it");

      // A render that fails takes the half-written folder with it.
      await writeFile(join(f.directory, "marker"), "");
      await expect(
        exportResolve(
          {
            project,
            composition: "index.html",
            name: "Layers",
            timeline: edit(),
            size: { width: 320, height: 240 },
            images: new Map(),
          },
          {
            directory: f.directory,
            copyMedia: false,
            render: async () => {
              throw new Error("no browser");
            },
          },
        ),
      ).rejects.toThrow("no browser");
      expect(
        (await readdir(f.directory)).filter((name) =>
          name.startsWith("Layers Resolve"),
        ),
      ).toEqual(["Layers Resolve"]);
    } finally {
      await f.close();
    }
  },
  60_000,
);

test.skipIf(!Bun.which("ffmpeg"))(
  "a footage-only export says what it is doing, one sound at a time",
  async () => {
    const f = await projectFixture();
    try {
      const project = await f.store.create({
        name: "Footage",
        width: 320,
        height: 240,
        duration: 2,
      });
      const names = ["one.wav", "two.wav"];
      for (const name of names) {
        const child = Bun.spawn([
          "ffmpeg",
          ...["-v", "error", "-nostdin", "-f", "lavfi", "-i", "sine=d=2"],
          ...["-ac", "1", join(project.path, name)],
        ]);
        expect(await child.exited).toBe(0);
      }
      const timeline = applyAll(
        {
          fps: { num: 30, den: 1 },
          duration: 60,
          tracks: [newTrack(0, "audio")],
          clips: [],
          markers: [],
          range: { in: null, out: null },
        },
        names.map((src, index) =>
          CommandSchema.parse({
            type: "insert",
            track: 0,
            at: index * 30,
            clip: { id: src, kind: "audio", src, duration: 30 },
          }),
        ),
      );
      const stages: string[] = [];
      await exportResolve(
        {
          project,
          composition: "index.html",
          name: "Footage",
          timeline,
          size: { width: 320, height: 240 },
          images: new Map(),
        },
        {
          directory: f.directory,
          copyMedia: true,
          onStage: (stage) => stages.push(stage),
          render: async () => {
            throw new Error("There is no layer to render.");
          },
        },
      );
      expect(stages).toEqual([
        "Converting sound 1 of 2",
        "Converting sound 2 of 2",
        "Copying media",
        "Writing Resolve package",
      ]);
    } finally {
      await f.close();
    }
  },
  30_000,
);

test.skipIf(!Bun.which("ffmpeg"))(
  "a ramped clip dissolving into footage leaves the dissolve to Resolve, with handles in its render",
  async () => {
    const shot = (id: string, at: number) => ({
      type: "insert",
      track: 0,
      at,
      clip: { id, kind: "video", src: "shot.mp4", duration: 60, mediaStart: 1 },
    });
    const timeline = applyAll(
      {
        fps: { num: 30, den: 1 },
        duration: 180,
        tracks: [newTrack(0, "video")],
        clips: [],
        markers: [],
        range: { in: null, out: null },
      },
      [
        shot("before", 0),
        shot("ramp", 60),
        shot("after", 120),
        {
          type: "setSpeed",
          clipId: "ramp",
          points: [
            { frame: 0, speed: 0.5 },
            { frame: 59, speed: 2 },
          ],
        },
        {
          type: "setTransition",
          from: "ramp",
          to: "after",
          transition: { duration: 10 },
        },
      ].map((command) => CommandSchema.parse(command)),
      { mediaLengths: new Map([["shot.mp4", 10]]) },
    );
    const [layer] = layerTracks(timeline, new Set(["before", "after"]));
    // The render runs five frames past the cut, where the dissolve ends.
    expect(layer).toMatchObject({ start: 60, end: 125 });
    expect(layer!.handles).toEqual(new Map([["ramp", ["out"]]]));

    const f = await projectFixture();
    try {
      const project = await f.store.create({
        name: "Ramp dissolve",
        width: 320,
        height: 240,
        duration: 6,
      });
      const ffmpeg = async (args: string[]) => {
        const child = Bun.spawn(
          ["ffmpeg", "-v", "error", "-nostdin", ...args],
          {
            stderr: "pipe",
          },
        );
        if ((await child.exited) !== 0)
          throw new Error(await new Response(child.stderr).text());
      };
      await ffmpeg([
        ...["-f", "lavfi", "-i", "color=c=red:s=320x240:r=30:d=10"],
        ...["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"],
        join(project.path, "shot.mp4"),
      ]);
      const result = await exportResolve(
        {
          project,
          composition: "index.html",
          name: "Ramp dissolve",
          timeline,
          size: { width: 320, height: 240 },
          images: new Map(),
        },
        {
          directory: f.directory,
          copyMedia: true,
          render: async (layer, output) => {
            const path = join(output.directory, output.filename);
            await ffmpeg([
              ...["-f", "lavfi", "-i"],
              `color=c=black:s=320x240:r=30:d=${(layer.end - layer.start) / 30},format=yuva444p10le`,
              ...["-c:v", "prores_ks", "-profile:v", "4444", path],
            ]);
            return path;
          },
        },
      );
      const fcpxml = await readFile(result.timeline, "utf8");
      // The ramp's cut is the first two seconds of its render, the dissolve centred on its end.
      expect(fcpxml).toMatch(
        /<video ref="r\d+" name="[^"]*" offset="2s" start="0s" duration="2s"/,
      );
      expect(fcpxml).toContain(
        '<transition name="Cross Dissolve" offset="23/6s" duration="1/3s">',
      );
      // The footage plays from the original; only the render is packaged.
      expect(await readdir(join(result.outputPath, "Media"))).toEqual([
        "shot.mp4",
      ]);
    } finally {
      await f.close();
    }
  },
  60_000,
);

test.skipIf(!Bun.which("ffmpeg"))(
  "a missing LUT stops the export before any layer is drawn",
  async () => {
    const f = await projectFixture();
    try {
      const project = await f.store.create({
        name: "Graded",
        width: 320,
        height: 240,
        duration: 2,
      });
      const child = Bun.spawn([
        "ffmpeg",
        ...["-v", "error", "-nostdin", "-f", "lavfi"],
        ...["-i", "color=c=red:s=320x240:r=30:d=2", "-pix_fmt", "yuv420p"],
        join(project.path, "camera.mp4"),
      ]);
      expect(await child.exited).toBe(0);
      const lut = { src: "luts/gone.cube" };
      const parsed = parseComposition(
        `<main data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="2">
          <h1 id="title" data-start="0" data-duration="1" data-track-index="1">Title</h1>
          <video id="camera" muted src="camera.mp4" data-start="0" data-duration="1" data-track-index="0"></video>
          <video id="drawn" muted src="camera.mp4" data-start="1" data-duration="1" data-track-index="0"></video>
        </main>`,
        emptyTimelineSettings(),
      );
      const drawn: string[] = [];
      for (const [id, grade] of [
        ["camera", { lut }],
        ["drawn", { lut, details: { vignette: 0.4 } }],
      ] as const)
        await expect(
          exportResolve(
            {
              project,
              composition: "index.html",
              name: "Graded",
              timeline: {
                ...parsed.timeline,
                clips: parsed.timeline.clips.map((clip) =>
                  clip.id === id ? { ...clip, grade } : clip,
                ),
              },
              size: { width: 320, height: 240 },
              images: new Map(),
            },
            {
              directory: f.directory,
              copyMedia: false,
              render: async (layer) => {
                drawn.push(...layer.clips.map(({ id }) => id));
                throw new Error("No layer should be drawn.");
              },
            },
          ),
        ).rejects.toThrow("The LUT luts/gone.cube is not in the project.");
      expect(drawn).toEqual([]);
    } finally {
      await f.close();
    }
  },
  30_000,
);
