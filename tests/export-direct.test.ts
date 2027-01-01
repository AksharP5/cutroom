import { expect, test } from "bun:test";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRenderWorkers } from "../src/server/hyperframes/jobs";
import { browserExecutable } from "../src/server/hyperframes/render";
import { adjustmentSources } from "../src/server/hyperframes/adjustmentCapture";
import type { Grade } from "../src/shared/timeline/grade";
import { planDirectExport } from "../src/server/hyperframes/directPlan";
import { prepareDirectExport } from "../src/server/hyperframes/directExport";
import { planWithShapes } from "../src/server/hyperframes/directShapes";
import {
  parseComposition,
  patchComposition,
} from "../src/server/timeline/composition";
import { applyAll } from "../src/shared/timeline/apply";
import type { ClipOrigin } from "../src/shared/timeline/apply";
import {
  CommandSchema,
  emptyTimelineSettings,
} from "../src/shared/timeline/schema";
import {
  WIDTH,
  HEIGHT,
  BAND,
  command,
  BT709,
  source,
  decode,
  frameNumber,
  sound,
  project,
  expectParity,
  titledProject,
  UNTAGGED_RGB,
} from "./export-fixture";

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "a look folds into a gentle grade's lookup, and takes its own where the fold would turn steep",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-fold-"));
    const fps = { num: 30, den: 1 };
    try {
      await source(join(root, "a.mp4"), "640x360", "30", BT709);
      const gentle = { adjust: { exposure: 0.2, contrast: 0.1 } };
      const steep = { adjust: { exposure: 1.5, contrast: 0.8 } };
      const look = { adjust: { contrast: 0.4, saturation: 0.3 } };
      const prepare = async (html: string, scratch: string) => {
        await writeFile(join(root, "index.html"), html);
        const plan = planDirectExport(html, fps, null);
        if ("reason" in plan) throw new Error(plan.reason);
        const prepared = await prepareDirectExport(
          plan,
          root,
          "index.html",
          join(root, scratch),
          fps,
          new AbortController().signal,
        );
        if ("reason" in prepared) throw new Error(prepared.reason);
        return prepared.pieces;
      };
      const lookups = async (grade: Grade, over: Grade = look) => {
        const [piece] = await prepare(
          project(
            fps,
            [{ src: "a.mp4", start: 0, frames: 30, mediaStart: 0 }],
            { grade, look: over },
          ),
          "prepared",
        );
        return [piece!.cubes.length, piece!.adjustmentCubes.length];
      };
      expect(await lookups(gentle)).toEqual([1, 0]);
      // A dark clip rescued: folding the look after it put 2.8% of colours over 4/255 off, split 0.3%.
      expect(await lookups(steep)).toEqual([2, 0]);
      // The same rescue as the look, over a gentle clip grade, would steepen the fold too.
      expect(await lookups(gentle, steep)).toEqual([2, 0]);
      // The first clip folds its grade into the look. The zoomed second clip needs each alone,
      // so both files outlive the fold, and only the lookups some piece names are left.
      const pieces = await prepare(
        project(
          fps,
          [
            { src: "a.mp4", start: 0, frames: 15, mediaStart: 0 },
            { src: "a.mp4", start: 15, frames: 15, mediaStart: 15 },
          ],
          { grade: gentle, look, punch: { 1: { scale: 1.5, x: 0, y: 0 } } },
        ),
        "zoomed",
      );
      const named = new Set(
        pieces.flatMap((piece) => [...piece.cubes, ...piece.adjustmentCubes]),
      );
      expect(named.size).toBe(3);
      const grades = join(root, "zoomed", "grades");
      expect(
        new Set((await readdir(grades)).map((file) => join(grades, file))),
      ).toEqual(named);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

/** A half-second project that exports straight from its source, through the frame cache it is given. */
async function cachedExports(folder = "project") {
  const root = await mkdtemp(join(tmpdir(), "export-source-cache-"));
  const projectDir = join(root, folder);
  const cache = join(root, "frames");
  const fps = { num: 30, den: 1 };
  const active: ReturnType<typeof createRenderWorkers>[] = [];
  await mkdir(projectDir);
  const original = join(projectDir, "source.mp4");
  await source(original, "640x360", "30", BT709, true);
  await writeFile(
    join(projectDir, "index.html"),
    project(fps, [
      { src: "source.mp4", start: 0, frames: 15, mediaStart: 0.3 },
    ]).replace(/^<audio id="bed".*$/m, ""),
  );
  return {
    root,
    cache,
    projectDir,
    original,
    workers(scratch: string, dir = cache, maxBytes = 1024 ** 2) {
      const workers = createRenderWorkers({
        scratchDir: join(root, scratch),
        frameCache: { dir, maxBytes },
      });
      active.push(workers);
      return workers;
    },
    async run(
      workers: ReturnType<typeof createRenderWorkers>,
      filename: string,
      quality: "standard" | "high" = "standard",
    ) {
      const outputPath = join(root, filename);
      const state = workers.start(
        {
          project: { id: "direct", dir: projectDir },
          outputPath,
          format: "mp4",
          fps,
          quality,
          jobId: filename,
        },
        { filename, directory: root, range: null },
      );
      const deadline = Date.now() + 15_000;
      while (state.status === "rendering" && Date.now() < deadline)
        await Bun.sleep(25);
      expect(state.error).toBeUndefined();
      expect(state.renderer).toBe("direct");
      return outputPath;
    },
    async entries() {
      return (await readdir(cache)).filter((name) =>
        /^cutroom-source-v\d+-.*\.mp4$/.test(name),
      );
    },
    async close() {
      await Promise.all(active.map((workers) => workers.cancelAll()));
      await rm(root, { recursive: true, force: true });
    },
  };
}

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "VP9 and ProRes footage exports without the browser, except while a see-through clip shows",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-opaque-"));
    const fps = { num: 30, den: 1 };
    const refusal = async (name: string, pixels: string, codec: string[]) => {
      const made = Bun.spawnSync([
        ...["ffmpeg", "-v", "error", "-f", "lavfi", "-i"],
        `color=red@0.5:size=640x360:rate=30:duration=1,format=${pixels}`,
        ...codec,
        join(root, name),
      ]);
      if (!made.success) throw new Error(made.stderr.toString());
      const html = project(fps, [
        { src: name, start: 0, frames: 30, mediaStart: 0 },
      ]);
      await writeFile(join(root, "index.html"), html);
      const plan = planDirectExport(html, fps, null);
      if ("reason" in plan) throw new Error(plan.reason);
      const prepared = await prepareDirectExport(
        plan,
        root,
        "index.html",
        join(root, "scratch"),
        fps,
        new AbortController().signal,
      );
      return "reason" in prepared ? prepared.reason : null;
    };
    const vp9 = ["-c:v", "libvpx-vp9", "-cpu-used", "8"];
    const prores = ["-c:v", "prores_ks", "-profile:v"];
    try {
      expect(await refusal("web.webm", "yuv420p", vp9)).toBeNull();
      expect(
        await refusal("camera.mov", "yuv422p10le", [...prores, "2"]),
      ).toBeNull();
      expect(await refusal("logo.webm", "yuva420p", vp9)).toBe(
        "logo.webm needs the whole frame because it is see-through",
      );
      expect(await refusal("logo.mov", "yuva444p10le", [...prores, "4"])).toBe(
        "logo.mov needs the whole frame because it is see-through",
      );

      const cut = project(fps, [
        { src: "camera.mov", start: 0, frames: 30, mediaStart: 0 },
        { src: "logo.webm", start: 30, frames: 20, mediaStart: 0 },
        { src: "web.webm", start: 50, frames: 30, mediaStart: 0 },
      ]);
      const plan = await planWithShapes(
        (shapes, refusals) =>
          planDirectExport(
            cut,
            fps,
            null,
            undefined,
            undefined,
            undefined,
            shapes,
            refusals,
          ),
        root,
      );
      if ("reason" in plan) throw new Error(plan.reason);
      expect(
        plan.segments.map(({ kind, start, end }) => [kind, start, end]),
      ).toEqual([
        ["source", 0, 30],
        ["capture", 30, 50],
        ["source", 50, 80],
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "an MP4 leaves out where its clips were filmed, their notes and chapters, and an MXF's timecode",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-tags-"));
    const fps = { num: 30, den: 1 };
    const footage = [
      ...["-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=1"],
      ...["-f", "lavfi", "-i", "sine=r=48000:d=1"],
    ];
    const scratchDir = `${root}-scratch`;
    const workers = createRenderWorkers({ scratchDir });
    try {
      const notes = join(root, "notes.txt");
      await writeFile(
        notes,
        ";FFMETADATA1\ncomment=private note\nlocation=+40.7128-074.0060/\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=900\ntitle=private chapter\n",
      );
      await command([
        ...["ffmpeg", "-v", "error", ...footage, "-i", notes],
        ...["-map_metadata", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p"],
        join(root, "phone.mp4"),
      ]);
      await command([
        ...["ffmpeg", "-v", "error", ...footage],
        ...["-c:v", "libx264", "-bf", "0", "-pix_fmt", "yuv420p"],
        ...["-c:a", "pcm_s16le", "-timecode", "01:02:03:04"],
        join(root, "card.mxf"),
      ]);
      // The browser draws the blended card between them, so the film is joined from both kinds of part.
      await writeFile(
        join(root, "index.html"),
        project(fps, [
          { src: "phone.mp4", start: 0, frames: 20, mediaStart: 0 },
          { src: "card.mxf", start: 25, frames: 20, mediaStart: 0 },
        ]).replace(
          /^<audio id="bed".*$/m,
          `<div id="card" class="clip" data-start="0.7" data-duration="0.1" data-track-index="3" style="mix-blend-mode:screen">Card</div>`,
        ),
      );
      const outputPath = join(root, "film.mp4");
      const state = workers.start(
        {
          project: { id: "tags", dir: root },
          outputPath,
          format: "mp4",
          fps,
          quality: "high",
          jobId: "tags",
        },
        { filename: "film.mp4", directory: root, range: null },
      );
      const deadline = Date.now() + 45_000;
      while (state.status === "rendering" && Date.now() < deadline)
        await Bun.sleep(50);
      expect(state.error).toBeUndefined();
      expect(state.status).toBe("complete");
      const film = await readFile(outputPath);
      expect(film.includes("private")).toBe(false);
      expect(film.includes("+40.7128")).toBe(false);
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "a direct export keeps every frame when some clips last a single frame",
  async () => {
    const f = await cachedExports();
    try {
      const lengths = [1, 6, 1, 1, 6];
      const clips = lengths.map((frames, index) => ({
        src: "source.mp4",
        start: lengths.slice(0, index).reduce((sum, n) => sum + n, 0),
        frames,
        mediaStart: (index * 6) / 30,
      }));
      await writeFile(
        join(f.projectDir, "index.html"),
        project({ num: 30, den: 1 }, clips).replace(/^<audio id="bed".*$/m, ""),
      );
      const picture = await decode(await f.run(f.workers("scratch"), "a.mp4"));
      const size = WIDTH * HEIGHT * 3;
      expect(
        Array.from({ length: picture.length / size }, (_, frame) =>
          frameNumber(picture.subarray(frame * size, (frame + 1) * size)),
        ),
      ).toEqual([0, 6, 7, 8, 9, 10, 11, 12, 18, 24, 25, 26, 27, 28, 29]);
    } finally {
      await f.close();
    }
  },
  35_000,
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "a repeated direct export restores its source part, and matches exports without the cache",
  async () => {
    const f = await cachedExports("Interview 100% [final]");
    try {
      const workers = f.workers("scratch");
      const first = await f.run(workers, "first.mp4");
      const picture = await decode(first);
      const tone = await sound(first);
      const [name] = await f.entries();
      expect(name).toBeDefined();
      const path = join(f.cache, name!);
      const old = new Date(1_000);
      await utimes(path, old, old);
      const before = await stat(path);
      const repeat = await f.run(workers, "repeat.mp4");
      const after = await stat(path);
      expect(after.ino).toBe(before.ino);
      expect(after.mtimeMs).toBeGreaterThan(before.mtimeMs);
      expect(await f.entries()).toEqual([name!]);
      expect(await decode(repeat)).toEqual(picture);
      expect(await sound(repeat)).toEqual(tone);

      const disabled = join(f.root, "disabled");
      const uncached = await f.run(
        f.workers("uncached", disabled, 0),
        "uncached.mp4",
      );
      expect(await decode(uncached)).toEqual(picture);
      expect(await sound(uncached)).toEqual(tone);
      expect(await readdir(disabled)).toEqual([]);

      const blockedCache = join(f.root, "blocked");
      await writeFile(blockedCache, "This file blocks the cache directory.");
      const blocked = await f.run(
        f.workers("unavailable", blockedCache),
        "blocked.mp4",
      );
      expect(await decode(blocked)).toEqual(picture);
    } finally {
      await f.close();
    }
  },
  35_000,
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "direct exports make a source part again when it is damaged, or the source or quality changes",
  async () => {
    const f = await cachedExports();
    try {
      const workers = f.workers("scratch");
      const picture = await decode(await f.run(workers, "first.mp4"));
      const [name] = await f.entries();
      expect(name).toBeDefined();
      const path = join(f.cache, name!);
      const { size } = await stat(path);
      await truncate(path, Math.floor(size / 2));
      const repaired = await f.run(workers, "repaired.mp4");
      expect((await stat(path)).size).toBe(size);
      expect(await decode(repaired)).toEqual(picture);

      const high = await f.run(workers, "high.mp4", "high");
      expect(await f.entries()).toHaveLength(2);
      expect(await decode(high)).not.toEqual(picture);

      const alternate = join(f.projectDir, "replacement.mp4");
      const originalTime = await stat(f.original);
      await source(alternate, "640x360", "30", `hue=h=180,${BT709}`, true);
      await utimes(alternate, originalTime.atime, originalTime.mtime);
      await rename(alternate, f.original);
      const replacement = await f.run(workers, "replacement.mp4");
      expect(await f.entries()).toHaveLength(3);
      expect(await decode(replacement)).not.toEqual(picture);
    } finally {
      await f.close();
    }
  },
  35_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "direct upscale keeps source chroma detail until the delivery frame is sized",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-chroma-"));
    const scratchDir = `${root}-scratch`;
    const workers = createRenderWorkers({ scratchDir });
    const filename = "export.mp4";
    try {
      await command([
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        `nullsrc=s=${WIDTH / 2}x${HEIGHT / 2}:r=30:d=1,format=yuv444p,geq=lum=128:cb='if(mod(X,2),80,176)':cr=128`,
        "-c:v",
        "libx264",
        "-crf",
        "0",
        "-colorspace",
        "bt709",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        "-color_range",
        "tv",
        join(root, "stripes.mp4"),
      ]);
      await writeFile(
        join(root, "index.html"),
        `<!doctype html><html><head><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#000}main{position:relative;width:100%;height:100%;overflow:hidden}</style></head><body><main id="main" data-composition-id="main" data-no-timeline data-width="${WIDTH}" data-height="${HEIGHT}" data-duration="1"><video id="video" src="stripes.mp4" muted data-start="0" data-duration="1" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain"></video></main></body></html>`,
      );
      const outputPath = join(root, filename);
      const state = workers.start(
        {
          project: { id: "direct", dir: root },
          outputPath,
          format: "mp4",
          fps: { num: 30, den: 1 },
          quality: "high",
          jobId: filename,
        },
        { filename, directory: root, range: null },
      );
      const deadline = Date.now() + 15_000;
      while (state.status === "rendering" && Date.now() < deadline)
        await Bun.sleep(50);
      expect(state.error).toBeUndefined();
      expect(state.renderer).toBe("direct");
      const frame = await command([
        "ffmpeg",
        "-v",
        "error",
        "-i",
        outputPath,
        "-frames:v",
        "1",
        "-pix_fmt",
        "yuv420p",
        "-f",
        "rawvideo",
        "pipe:1",
      ]);
      // Each source stripe is a full chroma sample wide in the delivery frame.
      const chroma = WIDTH * HEIGHT + (WIDTH / 2) * 50;
      for (let x = 40; x < 48; x += 2)
        expect(
          Math.abs(frame[chroma + x]! - frame[chroma + x + 1]!),
        ).toBeGreaterThan(30);
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  20_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "sped up, slowed and cut ramped clips show the source frames frame capture shows",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-speed-"));
    const scratchDir = `${root}-scratch`;
    const direct = createRenderWorkers({ scratchDir });
    const capture = createRenderWorkers({ scratchDir, directExport: false });
    const fps = { num: 30, den: 1 };
    const ramp = JSON.stringify({
      version: 1,
      lanes: [
        {
          target: "rate",
          offset: 0.2,
          points: [
            { t: 0, v: 3, ease: "in-out" },
            { t: 0.5, v: 0.4 },
          ],
        },
      ],
    });
    const speeds = [
      'data-playback-rate="2.5"',
      'data-playback-rate="0.4"',
      `data-automation='${ramp}'`,
    ];
    try {
      await Promise.all([
        source(join(root, "a.mp4"), "640x360", "24", BT709, true),
        command([
          "ffmpeg",
          ...["-v", "error", "-f", "lavfi", "-i"],
          "aevalsrc=0.2*sin(2*PI*(150*t+40*t*t)):s=48000:c=stereo:d=3",
          join(root, "bed.wav"),
        ]),
      ]);
      const html = project(
        fps,
        speeds.map((_, index) => ({
          src: "a.mp4",
          start: index * 20,
          frames: 20,
          mediaStart: index,
        })),
      );
      await writeFile(
        join(root, "index.html"),
        speeds.reduce(
          (page, speed, index) =>
            page.replace(`<video id="v${index}"`, `$& ${speed}`),
          html,
        ),
      );
      const outputs = [];
      for (const [workers, renderer] of [
        [direct, "direct"],
        [capture, "capture"],
      ] as const) {
        const filename = `${renderer}.mp4`;
        const state = workers.start(
          {
            project: { id: "speed", dir: root },
            outputPath: join(root, filename),
            format: "mp4",
            fps,
            quality: "high",
            jobId: filename,
          },
          { filename, directory: root, range: null },
        );
        const deadline = Date.now() + 90_000;
        while (state.status === "rendering" && Date.now() < deadline)
          await Bun.sleep(50);
        expect(state.error).toBeUndefined();
        expect(state.renderer).toBe(renderer);
        outputs.push(state.outputPath);
      }
      await expectParity(outputs[0]!, outputs[1]!, 60);
    } finally {
      await Promise.all([direct.cancelAll(), capture.cancelAll()]);
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  180_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "footage over a photo or with a shadow shows every frame once at a film rate",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-held-"));
    const workers = createRenderWorkers({ scratchDir: `${root}-scratch` });
    const fps = { num: 24000, den: 1001 };
    const box = "position:absolute;inset:0;width:100%;height:100%";
    try {
      await source(join(root, "a.mp4"), "640x360", "24000/1001", BT709);
      await command([
        ...["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=gray:s=64x36"],
        ...["-vf", UNTAGGED_RGB, "-frames:v", "1", join(root, "photo.png")],
      ]);
      // 48 frames over the photo, then 48 with a shadow over the page.
      await writeFile(
        join(root, "index.html"),
        `<!doctype html>
<html lang="en"><head><meta charset="UTF-8">
<style>* { box-sizing: border-box; } html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; } body { background: #111111; } .stage { position: relative; width: 100%; height: 100%; overflow: hidden; }</style></head>
<body><main id="main" data-composition-id="main" data-no-timeline data-width="${WIDTH}" data-height="${HEIGHT}" data-duration="0" class="stage">
<img id="photo" class="clip" src="photo.png" style="${box}" data-start="0" data-duration="2.002" data-track-index="0">
<video id="over" muted src="a.mp4" style="${box};border-radius:8px" data-start="0" data-duration="2.002" data-media-start="0" data-track-index="1"></video>
<video id="shadowed" muted src="a.mp4" style="${box};scale:0.9;filter:drop-shadow(0px 8px 12px #000000)" data-start="2.002" data-duration="2.002" data-media-start="2.002" data-track-index="1"></video>
</main></body></html>`,
      );
      const state = workers.start(
        {
          project: { id: "held", dir: root },
          outputPath: join(root, "held.mp4"),
          format: "mp4",
          fps,
          quality: "high",
          jobId: "held.mp4",
        },
        { filename: "held.mp4", directory: root, range: null },
      );
      const deadline = Date.now() + 60_000;
      while (state.status === "rendering" && Date.now() < deadline)
        await Bun.sleep(50);
      expect(state.error).toBeUndefined();
      expect(state.renderer).toBe("direct");
      const pixels = await decode(state.outputPath);
      const size = WIDTH * HEIGHT * 3;
      const shown = Array.from({ length: pixels.length / size }, (_, index) =>
        frameNumber(
          pixels.subarray(index * size, (index + 1) * size),
          index < 48
            ? undefined
            : (x, y) => [x * 0.9 + WIDTH * 0.05, y * 0.9 + HEIGHT * 0.05],
        ),
      );
      expect(shown).toEqual([...Array(96).keys()]);
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
      await rm(`${root}-scratch`, { recursive: true, force: true });
    }
  },
  90_000,
);

/**
 * Lossless frames take about ten times a JPEG's disk, so only the videos a grade changes take
 * them: graded themselves or inside a graded element, or under a graded layer while it shows.
 */
test("only the videos a grade changes extract lossless frames", () => {
  const grade = (value: object) =>
    ` data-color-grading="${JSON.stringify(value).replaceAll('"', "&quot;")}"`;
  const strong = grade({ adjust: { exposure: 1.5, contrast: 0.8 } });
  const video = (id: string, attributes = "") =>
    `<video id="${id}" src="${id}.mp4" data-start="0" data-duration="10"${attributes}></video>`;
  const reached = (body: string) => {
    const { graded } = adjustmentSources(
      `<!doctype html><html><body><main data-composition-id="main">${body}</main></body></html>`,
    );
    return { ...graded, videos: [...graded.videos] };
  };
  const none = { videos: [], spans: [], all: false };
  // A graded still, and a grade mixed in at intensity 0, change no video's frames.
  expect(reached(video("talk") + `<img src="logo.png"${strong}>`)).toEqual(
    none,
  );
  expect(
    reached(video("talk", grade({ adjust: { exposure: 1.5 }, intensity: 0 }))),
  ).toEqual(none);
  // A graded b-roll clip, and a clip inside a graded element, take lossless frames alone.
  expect(
    reached(
      video("talk") +
        video("broll", strong) +
        `<div${strong}>${video("inset")}</div>`,
    ),
  ).toEqual({ ...none, videos: ["broll", "inset"] });
  // A graded layer reaches every video while it shows; an ungraded one, none.
  expect(
    reached(
      video("talk") +
        `<div data-cutroom-adjustment data-start="2" data-duration="3"${strong}></div>` +
        `<div data-cutroom-adjustment data-start="6" data-duration="1"></div>`,
    ),
  ).toEqual({ ...none, spans: [{ start: 2, end: 5 }] });
});

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a strong grade gives frame capture the colours it gives the export from the source",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-strong-grade-"));
    const scratchDir = `${root}-scratch`;
    const direct = createRenderWorkers({ scratchDir });
    const capture = createRenderWorkers({ scratchDir, directExport: false });
    const fps = { num: 30, den: 1 };
    // A dark clip rescued: three quarters dimmer below its frame number, then brought back up
    // by a grade whose slope multiplies any error in the picture it grades about fivefold.
    const rescue = { adjust: { exposure: 1.5, contrast: 0.8 } };
    const clips = [{ src: "dark.mp4", start: 0, frames: 30, mediaStart: 1 }];
    try {
      await Promise.all([
        source(
          join(root, "dark.mp4"),
          "640x360",
          "30",
          `drawbox=x=0:y=${BAND}:w=${WIDTH}:h=${HEIGHT - BAND}:color=black@0.75:t=fill,${BT709}`,
          true,
        ),
        command([
          "ffmpeg",
          ...["-v", "error", "-f", "lavfi", "-i"],
          "aevalsrc=0.2*sin(2*PI*(150*t+40*t*t)):s=48000:c=stereo:d=2",
          join(root, "bed.wav"),
        ]),
      ]);
      // The same clip at twice the size of the video.
      await command([
        ...["ffmpeg", "-v", "error", "-i", join(root, "dark.mp4")],
        ...["-vf", "scale=1280:720:flags=bicubic", "-crf", "12"],
        join(root, "large.mp4"),
      ]);
      const large = clips.map((clip) => ({ ...clip, src: "large.mp4" }));
      // The grade on the clip, on one the video shrinks, then the same grade as a look over it.
      for (const [index, { shots, ...extras }] of [
        { shots: clips, grade: rescue },
        { shots: large, grade: rescue },
        { shots: clips, look: rescue },
      ].entries()) {
        await writeFile(join(root, "index.html"), project(fps, shots, extras));
        const outputs = [];
        for (const [workers, renderer] of [
          [capture, "capture"],
          [direct, "direct"],
        ] as const) {
          const filename = `${renderer}-${index}.mp4`;
          const state = workers.start(
            {
              project: { id: "strong-grade", dir: root },
              outputPath: join(root, filename),
              format: "mp4",
              fps,
              quality: "high",
              jobId: filename,
            },
            { filename, directory: root, range: null },
          );
          const deadline = Date.now() + 90_000;
          while (state.status === "rendering" && Date.now() < deadline)
            await Bun.sleep(50);
          expect(state.error).toBeUndefined();
          expect(state.renderer).toBe(renderer);
          outputs.push(state.outputPath);
        }
        await expectParity(outputs[1]!, outputs[0]!, 30);
        // Nearly every sample must agree too: grading JPEG frames, frame capture put over 6% of
        // them more than 8/255 from the export from the source; grading lossless frames, 0.05%.
        const [a, b] = await Promise.all(outputs.map(decode));
        let far = 0;
        for (let i = 0; i < a!.length; i++)
          if (Math.abs(a![i]! - b![i]!) > 8) far++;
        expect(far / a!.length).toBeLessThan(0.01);
      }
    } finally {
      await Promise.all([direct.cancelAll(), capture.cancelAll()]);
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  180_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "frame capture keeps a photo that plays under a look over the whole video",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-graded-photo-"));
    const scratchDir = `${root}-scratch`;
    const direct = createRenderWorkers({ scratchDir });
    const capture = createRenderWorkers({ scratchDir, directExport: false });
    const fps = { num: 30, den: 1 };
    try {
      await source(join(root, "a.mp4"), "640x360", "30", BT709, true);
      await command([
        "ffmpeg",
        ...["-v", "error", "-f", "lavfi", "-i", "testsrc=s=640x360"],
        ...["-vf", `format=rgb24,${UNTAGGED_RGB}`, "-frames:v", "1"],
        join(root, "photo.png"),
      ]);
      const box =
        "position:absolute;inset:0;width:100%;height:100%;object-fit:contain";
      const look = JSON.stringify({
        adjust: { exposure: 0.2, contrast: 0.1 },
      }).replaceAll('"', "&quot;");
      // The photo sits over the footage, then holds alone after the footage ends.
      await writeFile(
        join(root, "index.html"),
        `<!doctype html>
<html lang="en"><head><meta charset="UTF-8">
<style>* { box-sizing: border-box; } html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; } body { background: #111111; } .stage { position: relative; width: 100%; height: 100%; overflow: hidden; }</style></head>
<body><main id="main" data-composition-id="main" data-no-timeline data-width="${WIDTH}" data-height="${HEIGHT}" data-duration="0" class="stage">
<video id="a" src="a.mp4" muted style="${box}" data-start="0" data-duration="${20 / 30}" data-media-start="0" data-track-index="0"></video>
<img id="photo" class="clip" src="photo.png" style="${box};scale:0.5" data-start="${10 / 30}" data-duration="${20 / 30}" data-track-index="1">
<div id="look" class="clip" data-start="0" data-duration="1" data-track-index="2" data-cutroom-adjustment data-color-grading="${look}"></div>
<audio id="voice" src="a.mp4" data-start="0" data-duration="1" data-track-index="1"></audio>
</main></body></html>`,
      );
      const outputs = [];
      for (const [workers, renderer] of [
        [capture, "capture"],
        [direct, "direct"],
      ] as const) {
        const filename = `${renderer}.mp4`;
        const state = workers.start(
          {
            project: { id: "graded-photo", dir: root },
            outputPath: join(root, filename),
            format: "mp4",
            fps,
            quality: "high",
            jobId: filename,
          },
          { filename, directory: root, range: null },
        );
        const deadline = Date.now() + 90_000;
        while (state.status === "rendering" && Date.now() < deadline)
          await Bun.sleep(50);
        expect(state.error).toBeUndefined();
        expect(state.renderer).toBe(renderer);
        outputs.push(state.outputPath);
      }
      await expectParity(outputs[1]!, outputs[0]!, 30);
    } finally {
      await Promise.all([direct.cancelAll(), capture.cancelAll()]);
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  120_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "frame capture keeps the pictures CSS draws under a look",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-graded-css-"));
    const scratchDir = `${root}-scratch`;
    const capture = createRenderWorkers({ scratchDir, directExport: false });
    try {
      await mkdir(join(root, "css"));
      await Promise.all([
        ...[
          ["picture", "0x3070c0"],
          ["earlier", "0xc07030"],
        ].map(([name, colour]) =>
          command([
            "ffmpeg",
            ...["-v", "error", "-f", "lavfi", "-i"],
            `color=${colour}:s=64x64,format=rgb24`,
            ...["-frames:v", "1", join(root, `${name}.png`)],
          ]),
        ),
        copyFile(
          fileURLToPath(import.meta.resolve("gsap/dist/gsap.min.js")),
          join(root, "gsap.min.js"),
        ),
        writeFile(
          join(root, "css", "scene.css"),
          '@import "imported.css"; #linked { background: url(../picture.png); }',
        ),
        writeFile(
          join(root, "css", "imported.css"),
          "#imported { background: url(../picture.png); }",
        ),
      ]);
      const boxes = [
        '<img src="picture.png">',
        "<div style=\"background-image:url('picture.png')\"></div>",
        '<div id="before"></div>',
        '<div id="linked"></div>',
        '<div id="imported"></div>',
        '<div style="border:40px solid;border-image:url(picture.png) 40% fill"></div>',
        '<div id="changing" style="background:url(earlier.png)"></div>',
        '<div id="added"></div>',
      ];
      // When the last two boxes change, and a clip below them starts.
      const later = 3;
      await writeFile(
        join(root, "index.html"),
        `<!doctype html>
<html lang="en"><head><meta charset="UTF-8"><link rel="stylesheet" href="css/scene.css"><script src="gsap.min.js"></script>
<style>body { margin: 0; background: #111111; } #scene { display: flex; } #scene > * { box-sizing: border-box; width: 80px; height: 80px; } #late { position: absolute; top: 80px; left: 0; width: 80px; height: 80px; background: url("picture.png?late"); } #before::before { content: ""; display: block; height: 100%; background: url("picture.png"); }</style></head>
<body><main id="main" data-composition-id="main" data-width="${WIDTH}" data-height="${HEIGHT}" data-duration="0.2">
<div id="scene" class="clip" data-start="0" data-duration="0.2" data-track-index="0">${boxes.join("")}</div>
<div id="late" class="clip" data-start="0.1" data-duration="0.1" data-track-index="0"></div>
<div id="look" class="clip" data-start="0" data-duration="0.2" data-track-index="1" data-cutroom-adjustment data-color-grading="${JSON.stringify({ adjust: { exposure: -0.5 } }).replaceAll('"', "&quot;")}"></div>
</main><script>
const tl = gsap.timeline({ paused: true });
tl.set("#changing", { backgroundImage: "url(picture.png)" }, 0.1);
const added = document.createElement("style");
document.head.append(added);
tl.call(() => added.sheet.insertRule("#added { background: url(picture.png); }"), null, 0.1);
window.__timelines = { main: tl };
</script></body></html>`,
      );
      const state = capture.start(
        {
          project: { id: "graded-css", dir: root },
          outputPath: join(root, "capture.mp4"),
          format: "mp4",
          fps: { num: 30, den: 1 },
          quality: "high",
          jobId: "capture",
        },
        { filename: "capture.mp4", directory: root, range: null },
      );
      const deadline = Date.now() + 90_000;
      while (state.status === "rendering" && Date.now() < deadline)
        await Bun.sleep(50);
      expect(state.error).toBeUndefined();
      const pixels = await decode(state.outputPath);
      const middle = (frame: number, box: number) => {
        const [x, y] = [(box % 8) * 80 + 40, Math.floor(box / 8) * 80 + 40];
        const at = ((frame * HEIGHT + y) * WIDTH + x) * 3;
        return [...pixels.subarray(at, at + 3)];
      };
      const picture = middle(0, 0);
      // Half a stop down from the picture's own blue.
      expect(picture[2]).toBeGreaterThan(120);
      for (let frame = 0; frame < 6; frame++)
        for (let box = 0; box <= boxes.length; box++) {
          const error = Math.max(
            ...middle(frame, box).map((value, i) =>
              Math.abs(value - picture[i]!),
            ),
          );
          const shown = `box ${box} in frame ${frame}`;
          if (box >= 6 && frame < later)
            expect(error, shown).toBeGreaterThan(50);
          else expect(error, shown).toBeLessThan(4);
        }
    } finally {
      await capture.cancelAll();
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  120_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "graded footage extracts lossless frames only while they fit, and says so when they do not",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-lossless-budget-"));
    const scratchDir = `${root}-scratch`;
    const fps = { num: 30, den: 1 };
    // A look over a short graded clip, then a longer clip after it ends.
    const clips = [
      { src: "graded.mp4", start: 0, frames: 15, mediaStart: 1 },
      { src: "plain.mp4", start: 15, frames: 45, mediaStart: 1 },
    ];
    const look = { adjust: { exposure: 1.5, contrast: 0.8 } };
    try {
      await Promise.all([
        source(join(root, "graded.mp4"), "640x360", "30", BT709, true),
        source(join(root, "plain.mp4"), "640x360", "30", BT709),
        command([
          "ffmpeg",
          ...["-v", "error", "-f", "lavfi", "-i"],
          "aevalsrc=0.2*sin(2*PI*(150*t+40*t*t)):s=48000:c=stereo:d=2",
          join(root, "bed.wav"),
        ]),
      ]);
      await writeFile(
        join(root, "index.html"),
        project(fps, clips, { look, lookEnd: 15 }),
      );
      // Each cache entry holds one clip's frames: its extension and how many.
      const extracted = async (freeBytes: number) => {
        const cache = join(scratchDir, `frames-${freeBytes}`);
        const workers = createRenderWorkers({
          scratchDir,
          directExport: false,
          frameCache: { dir: cache, maxBytes: 1024 ** 3 },
          freeBytes,
        });
        try {
          const state = workers.start(
            {
              project: { id: "lossless-budget", dir: root },
              outputPath: join(root, `${freeBytes}.mp4`),
              format: "mp4",
              fps,
              quality: "draft",
              jobId: String(freeBytes),
            },
            { filename: `${freeBytes}.mp4`, directory: root, range: null },
          );
          const deadline = Date.now() + 90_000;
          while (state.status === "rendering" && Date.now() < deadline)
            await Bun.sleep(50);
          expect(state.error).toBeUndefined();
          const entries = (await readdir(cache)).filter((name) =>
            name.startsWith("hfcache-"),
          );
          const frames = await Promise.all(
            entries.map(async (entry) => {
              const names = (await readdir(join(cache, entry))).filter((name) =>
                name.startsWith("frame_"),
              );
              const kind = names[0]?.split(".").pop();
              return `${names.length < 30 ? "graded" : "plain"} ${kind}`;
            }),
          );
          return { frames: frames.sort(), notes: state.notes };
        } finally {
          await workers.cancelAll();
        }
      };
      // With room, the graded clip's frames are lossless and the clip after the look's are not.
      expect(await extracted(1024 ** 3)).toEqual({
        frames: ["graded png", "plain jpg"],
        notes: undefined,
      });
      // Past half the free disk, the graded clip keeps JPEG frames and the dialog says why.
      const { frames, notes } = await extracted(1024 ** 2);
      expect(frames).toEqual(["graded jpg", "plain jpg"]);
      expect(notes).toHaveLength(1);
      expect(notes![0]).toMatch(
        /^Graded footage was exported from compressed frames, .* needs at least \d+ MB free; 1 MB is free now\.$/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  240_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "MP4 preserves authored footage effects in the bundled GSAP slot",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-custom-script-"));
    const scratchDir = `${root}-scratch`;
    const workers = createRenderWorkers({ scratchDir });
    const fps = { num: 30, den: 1 };
    const filename = "export.mp4";
    try {
      await command([
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        `color=white:size=${WIDTH}x${HEIGHT}:rate=30`,
        "-frames:v",
        "8",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        join(root, "picture.mp4"),
      ]);
      await command([
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "anullsrc",
        "-t",
        "1",
        join(root, "bed.wav"),
      ]);
      await mkdir(join(root, "assets", "vendor"), { recursive: true });
      await writeFile(
        join(root, "assets", "vendor", "gsap.min.js"),
        'document.addEventListener("DOMContentLoaded", () => { document.getElementById("v0").style.filter = "invert(1)"; });',
      );
      const html = project(
        fps,
        [{ src: "picture.mp4", start: 0, frames: 8, mediaStart: 0 }],
        { titles: [{ start: 1, frames: 6 }] },
      )
        .replace(/<audio id="voice"[^>]*><\/audio>/, "")
        .replace(
          "</head>",
          '<script src="assets/vendor/gsap.min.js"></script></head>',
        );
      await writeFile(join(root, "index.html"), html);
      const state = workers.start(
        {
          project: { id: "script", dir: root },
          outputPath: join(root, filename),
          format: "mp4",
          fps,
          quality: "high",
          jobId: filename,
        },
        { filename, directory: root, range: { start: 0, end: 8 } },
      );
      const deadline = Date.now() + 45_000;
      while (state.status === "rendering" && Date.now() < deadline)
        await Bun.sleep(50);
      expect(state.error).toBeUndefined();
      const decoded = await decode(state.outputPath);
      const frameSize = WIDTH * HEIGHT * 3;
      expect(decoded.length).toBe(frameSize * 8);
      for (let frame = 0; frame < 8; frame++)
        expect(decoded[frame * frameSize]!).toBeLessThan(16);
      expect(state.renderer).toBe("capture");
      expect(state.captureNotes).toEqual([
        {
          start: 0,
          end: 8,
          reason:
            'The timeline loads an authored script at "assets/vendor/gsap.min.js"',
        },
      ]);
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a source part that fails stops a mixed export before its captured runs encode, and names the cause",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-failing-part-"));
    const scratchDir = `${root}-scratch`;
    const workers = createRenderWorkers({ scratchDir });
    const fps = { num: 30, den: 1 };
    const path = process.env.PATH;
    try {
      await Promise.all([
        source(join(root, "a.mp4"), "640x360", "30", BT709, true),
        source(join(root, "b.mp4"), "640x360", "30", BT709),
        command([
          ...["ffmpeg", "-v", "error", "-f", "lavfi", "-i"],
          "aevalsrc=0.15*sin(2*PI*180*t):s=48000:c=stereo:d=4",
          join(root, "bed.wav"),
        ]),
      ]);
      const base = parseComposition(
        project(fps, [
          { src: "a.mp4", start: 0, frames: 60, mediaStart: 0 },
          { src: "b.mp4", start: 60, frames: 60, mediaStart: 0 },
        ]),
        emptyTimelineSettings(),
      );
      const origins = new Map<string, ClipOrigin>();
      const timeline = applyAll(
        base.timeline,
        CommandSchema.array().parse([
          {
            type: "insert",
            track: 3,
            at: 20,
            clip: {
              kind: "adjustment",
              id: "blur",
              duration: 15,
              region: {
                effect: "blur",
                box: { x: 0.2, y: 0.2, width: 0.6, height: 0.6 },
                blur: 9,
              },
            },
          },
        ]),
        {
          mediaLengths: new Map([
            ["a.mp4", 5],
            ["b.mp4", 5],
            ["bed.wav", 4],
          ]),
          onCreate: (id, origin) => origins.set(id, origin),
        },
      );
      await writeFile(
        join(root, "index.html"),
        patchComposition(base, timeline, origins),
      );
      // b.mp4's source parts fail on every encoder, as a source that cannot be read would.
      const bin = join(root, "bin");
      const log = join(root, "ffmpeg.log");
      await mkdir(bin);
      await writeFile(
        join(bin, "ffmpeg"),
        `#!/bin/sh
echo "$*" >> '${log}'
case "$*" in *b.mp4*parts/source-*) echo "b.mp4 cannot be read" >&2; exit 1;; esac
exec '${Bun.which("ffmpeg")}' "$@"
`,
        { mode: 0o755 },
      );
      process.env.PATH = `${bin}:${path}`;
      const state = workers.start(
        {
          project: { id: "failing", dir: root },
          outputPath: join(root, "out.mp4"),
          format: "mp4",
          fps,
          quality: "standard",
          jobId: "failing",
        },
        { filename: "out.mp4", directory: root, range: null },
      );
      while (state.status === "rendering") await Bun.sleep(50);
      expect(state.status).toBe("failed");
      expect(state.error).toContain("b.mp4 cannot be read");
      // The span stopped when the part failed, before it encoded the blur it captured.
      const calls = await readFile(log, "utf8");
      expect(calls).toContain("parts/source-");
      expect(calls).not.toContain(".run-");
    } finally {
      process.env.PATH = path;
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  90_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a nested timeline's sound is in an MP4 with footage under it, however it is named or nested",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-nested-sound-"));
    const scratchDir = `${root}-scratch`;
    const workers = createRenderWorkers({ scratchDir });
    const fps = { num: 30, den: 1 };
    const filename = "export.mp4";
    const timeline = (id: string, body: string) =>
      `<!doctype html><html><head></head><body><main data-composition-id="${id}" data-width="${WIDTH}" data-height="${HEIGHT}" data-duration="${40 / 30}">${body}</main></body></html>`;
    const nested = (id: string, src: string, start: number) =>
      `<div id="${id}" class="clip" data-composition-id="${id}" data-composition-src="${src}" data-start="${start}" data-duration="${20 / 30}" data-track-index="2" data-width="${WIDTH}" data-height="${HEIGHT}"></div>`;
    try {
      await titledProject(root, fps);
      await command([
        "ffmpeg",
        ...["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440"],
        ...["-t", "2", join(root, "tone.wav")],
      ]);
      const tone = `<audio id="tone" src="tone.wav" data-start="0" data-duration="${20 / 30}" data-track-index="0"></audio>`;
      await writeFile(
        join(root, "index.html"),
        (await readFile(join(root, "index.html"), "utf8"))
          .replace(/<div id="t\d+"[^]*?<\/div>/g, "")
          .replace(
            "</main>",
            `${nested("spaced", "Cold%20open.html", 0)}${nested("outer", "Outer.html", 20 / 30)}</main>`,
          ),
      );
      await writeFile(
        join(root, "Cold open.html"),
        timeline("cold-open", tone),
      );
      await writeFile(
        join(root, "Outer.html"),
        timeline("outer-timeline", nested("inner", "Cold%20open.html", 0)),
      );
      const state = workers.start(
        {
          project: { id: "nested-sound", dir: root },
          outputPath: join(root, filename),
          format: "mp4",
          fps,
          quality: "high",
          jobId: filename,
        },
        { filename, directory: root, range: null },
      );
      const deadline = Date.now() + 90_000;
      while (state.status === "rendering" && Date.now() < deadline)
        await Bun.sleep(50);
      expect(state.error).toBeUndefined();
      const samples = await sound(state.outputPath);
      const peak = (frame: number) =>
        Math.max(...samples.slice(frame * 1600, (frame + 5) * 1600));
      expect(peak(5)).toBeGreaterThan(0.05);
      expect(peak(27)).toBeGreaterThan(0.05);
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  120_000,
);

test.skipIf(!browserExecutable() || !Bun.which("node"))(
  "a capture seek resolves the inferred duration once for its ended videos",
  async () => {
    const { default: puppeteer } = await import("puppeteer-core");
    const browser = await puppeteer.launch({
      executablePath: browserExecutable(),
      headless: true,
      args: ["--no-sandbox", "--mute-audio"],
    });
    try {
      const page = await browser.newPage();
      const videos = Array.from(
        { length: 80 },
        (_, start) =>
          `<video id="v${start}" muted data-start="${start}" data-duration="1"></video>`,
      ).join("");
      await page.setContent(
        `<!doctype html><main id="main" data-composition-id="main" data-no-timeline data-width="640" data-height="360" data-duration="0">${videos}</main>`,
      );
      const runtime = await command([
        "node",
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        `import { readFileSync } from "node:fs";
         import { renderCaptureRuntime } from ${JSON.stringify(
           new URL(
             "../src/server/hyperframes/renderIsolation.ts",
             import.meta.url,
           ).href,
         )};
         const runtime = new URL("hyperframe.runtime.iife.js", import.meta.resolve("@hyperframes/producer"));
         process.stdout.write(renderCaptureRuntime(readFileSync(runtime, "utf8")));`,
      ]);
      await page.addScriptTag({ content: runtime.toString() });
      await page.waitForFunction("window.__renderReady === true");
      const scans = await page.evaluate(() => {
        let count = 0;
        const query = document.querySelectorAll;
        document.querySelectorAll = new Proxy(query, {
          apply(target, receiver, args) {
            if (args[0] === "video[data-start], audio[data-start]") count++;
            return Reflect.apply(target, receiver, args);
          },
        });
        try {
          const { __player: player } = window as Window & {
            __player?: { renderSeek(time: number): void };
          };
          if (!player) throw new Error("Capture player did not start.");
          player.renderSeek(79.5);
          return count;
        } finally {
          document.querySelectorAll = query;
        }
      });
      // The runtime checks for timed media before scanning it to derive the
      // duration. Allow other seek work to do the same without a per-clip scan.
      expect(scans).toBeLessThan(12);
    } finally {
      await browser.close();
    }
  },
  15_000,
);

test.skipIf(!Bun.which("ffmpeg"))(
  "an export drawn only from footage is refused when its encoder can't fit in memory",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-footage-memory-"));
    const scratchDir = `${root}-scratch`;
    const workers = createRenderWorkers({
      scratchDir,
      freeMemory: 0.5 * 1024 ** 3,
    });
    const fps = { num: 30, den: 1 };
    try {
      await source(join(root, "a.mp4"), "640x360", "30", BT709, true);
      await writeFile(
        join(root, "index.html"),
        project(fps, [{ src: "a.mp4", start: 0, frames: 60, mediaStart: 0 }]),
      );
      const state = workers.start(
        {
          project: { id: "footage", dir: root },
          outputPath: join(root, "out.mp4"),
          format: "mp4",
          fps,
          quality: "draft",
          jobId: "footage",
        },
        { filename: "out.mp4", directory: root, range: null },
      );
      while (state.status === "rendering") await Bun.sleep(20);
      expect(state.error).toMatch(
        /^This export needs about 0\.7 GB of free memory and 0\.5 GB is free\. Close other apps and try again\.$/,
      );
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a mixed export reports audio work and encodes against the full output length",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-mixed-progress-"));
    const scratchDir = root + "-scratch";
    const workers = createRenderWorkers({ scratchDir });
    // Room for the browser or the footage's encoder, not both.
    const short = createRenderWorkers({
      scratchDir,
      freeMemory: 3 * 1024 ** 3,
      workload: async () => ({
        durationFrames: 90,
        fps: { num: 30, den: 1 },
      }),
    });
    try {
      await source(join(root, "shot.mp4"), "640x360", "30", BT709, true);
      await writeFile(
        join(root, "index.html"),
        `<!doctype html><html><head><style>
        html,body{margin:0;width:100%;height:100%;overflow:hidden}
        .stage{position:relative;width:100%;height:100%;overflow:hidden}
        #title{position:absolute;inset:0;background:#f00}
        </style></head><body><main id="main" class="stage" data-composition-id="main" data-no-timeline data-width="640" data-height="360" data-duration="3">
        <video id="v1" muted src="shot.mp4" data-start="0" data-duration="2" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain"></video>
        <div id="title" class="clip" data-start="2" data-duration="1" data-track-index="1"></div>
        <audio id="sound" src="shot.mp4" data-start="0" data-duration="3" data-track-index="2"></audio>
        </main></body></html>`,
      );
      const state = workers.start(
        {
          project: { id: "mixed-progress", dir: root },
          outputPath: join(root, "out.mp4"),
          format: "mp4",
          fps: { num: 30, den: 1 },
          quality: "draft",
          jobId: "mixed-progress",
        },
        { filename: "out.mp4", directory: root, range: null },
      );
      const stages = new Set<string>();
      let encoded = 0;
      while (state.status === "rendering") {
        const stage = state.stageProgress;
        if (stage) stages.add(stage.code);
        if (stage?.code === "encode" && stage.total === 90)
          encoded = Math.max(encoded, stage.done ?? 0);
        await Bun.sleep(10);
      }
      expect(state.error).toBeUndefined();
      expect(state.renderer).toBe("mixed");
      expect(stages.has("process_audio")).toBe(true);
      expect(encoded).toBeGreaterThanOrEqual(60);
      expect(state.stageProgress?.code).toBe("assemble");
      // A player that follows the label would shift the colour where the drawn title starts.
      const labels = await command([
        ...["ffprobe", "-v", "error", "-select_streams", "v"],
        ...["-show_entries", "frame=chroma_location", "-of", "csv=p=0"],
        state.outputPath,
      ]);
      expect(new Set(labels.toString().match(/[a-z]+/g))).toEqual(
        new Set(["left"]),
      );
      const slower = short.start(
        {
          project: { id: "mixed-short", dir: root },
          outputPath: join(root, "short.mp4"),
          format: "mp4",
          fps: { num: 30, den: 1 },
          quality: "draft",
          jobId: "mixed-short",
        },
        { filename: "short.mp4", directory: root, range: null },
      );
      const order: string[] = [];
      while (slower.status === "rendering") {
        const code = slower.stageProgress?.code;
        if (code && code !== order.at(-1)) order.push(code);
        await Bun.sleep(5);
      }
      expect(slower.error).toBeUndefined();
      expect(slower.renderer).toBe("mixed");
      expect(order.indexOf("encode")).toBeGreaterThanOrEqual(0);
      expect(order.indexOf("encode")).toBeLessThan(order.indexOf("capture"));
      const pictures = (path: string) =>
        command([
          ...["ffmpeg", "-v", "error", "-i", path, "-map", "0:v"],
          ...["-f", "framemd5", "-"],
        ]);
      expect((await pictures(slower.outputPath)).toString()).toBe(
        (await pictures(state.outputPath)).toString(),
      );
    } finally {
      await workers.cancelAll();
      await short.cancelAll();
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  60_000,
);
