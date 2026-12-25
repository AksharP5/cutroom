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
import { probeNvenc } from "../src/server/hyperframes/nvenc";
import { adjustmentSources } from "../src/server/hyperframes/adjustmentCapture";
import type { Grade } from "../src/shared/timeline/grade";
import type { Fps } from "../src/shared/timeline/schema";
import { defaultTitle } from "../src/shared/timeline/title";
import { titleAttributes, titleStyle } from "../src/server/timeline/titles";
import {
  keyframesAttribute,
  keyframeStyle,
} from "../src/server/timeline/keyframes";
import {
  transitionAttributes,
  transitionStyle,
} from "../src/server/timeline/transitions";
import { planDirectExport } from "../src/server/hyperframes/directPlan";
import { prepareDirectExport } from "../src/server/hyperframes/directExport";
import { captureDocument } from "../src/server/hyperframes/captureWorkload";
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

const WIDTH = 640;
const HEIGHT = 360;
/** Each source frame shows its own number as 16 bits across the top band, white for 1. */
const BAND = 32;

async function command(args: string[]) {
  const child = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const [bytes, error, code] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(error);
  return Buffer.from(bytes);
}

const BT709 =
  "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv";
const UNTAGGED = "format=yuv420p";
/** A PNG without colour chunks, which the browser draws as stored. */
const UNTAGGED_RGB =
  "setparams=color_primaries=unknown:color_trc=unknown:colorspace=unknown";

async function source(
  path: string,
  size: string,
  rate: string,
  colour: string,
  audio = false,
) {
  const width = Number(size.split("x")[0]);
  const band = (BAND * width) / WIDTH;
  const bits = Array.from(
    { length: 16 },
    (_, bit) =>
      `drawbox=x=${(bit * width) / 16}:y=0:w=${width / 16}:h=${band}:color=white:t=fill:enable='eq(mod(floor(n/${2 ** bit})\\,2)\\,1)'`,
  );
  await command([
    "ffmpeg",
    ...["-v", "error", "-nostdin", "-f", "lavfi", "-i"],
    `testsrc2=size=${size}:rate=${rate}:duration=5`,
    ...(audio
      ? [
          "-f",
          "lavfi",
          "-i",
          "aevalsrc=0.3*sin(2*PI*(200*t+60*t*t)):s=48000:d=5",
        ]
      : []),
    "-vf",
    `drawbox=x=0:y=0:w=${width}:h=${band}:color=black:t=fill,${bits.join(",")},${colour}`,
    ...["-c:v", "libx264", "-preset", "veryfast", "-crf", "12", "-g", "15"],
    ...(audio ? ["-c:a", "aac", "-b:a", "192k", "-shortest"] : ["-an"]),
    path,
  ]);
}

const decode = async (path: string) =>
  new Uint8Array(
    await command([
      "ffmpeg",
      ...["-v", "error", "-i", path, "-f", "rawvideo", "-pix_fmt", "rgb24"],
      "pipe:1",
    ]),
  );
const sound = async (path: string) => {
  const bytes = await command([
    "ffmpeg",
    ...["-v", "error", "-i", path, "-vn", "-ac", "1", "-ar", "48000"],
    ...["-f", "f32le", "pipe:1"],
  ]);
  return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
};
/** Where a point of the source picture lands in the output frame. */
type Drawn = (x: number, y: number) => [number, number];
/**
 * The number burned into the frame's band; cells drawn outside the frame read as zero. Too few
 * cells in frame would read the same on any frame, so that throws.
 */
const frameNumber = (frame: Uint8Array, drawn: Drawn = (x, y) => [x, y]) => {
  let value = 0;
  let seen = 0;
  for (let bit = 0; bit < 16; bit++) {
    const [x, y] = drawn((bit + 0.5) * (WIDTH / 16), BAND / 2).map(Math.round);
    if (x! < 0 || y! < 0 || x! >= WIDTH || y! >= HEIGHT) continue;
    seen++;
    const at = (y! * WIDTH + x!) * 3;
    if (frame[at]! + frame[at + 1]! + frame[at + 2]! > 3 * 128)
      value |= 1 << bit;
  }
  if (seen < 8)
    throw new Error(`Only ${seen} frame-number cells are in frame.`);
  return value;
};

type Clip = { src: string; start: number; frames: number; mediaStart: number };
/** Where a lower-left title of one 64 px line draws: 6% from the left, 27% from the bottom. */
const TITLE_BOX = { left: 36, top: 191, right: 368, bottom: 259 };

/**
 * The document Cutroom writes for linked cuts over a music bed, at the given rate, with optional
 * picture-only b-roll on the track above and a title on the track above that. A grade applies to
 * the cuts, and a look is an adjustment layer over everything until `lookEnd`. A punch-in scales
 * a cut about the frame's centre and moves it by `x` and `y` pixels, and a dissolve brings a cut
 * in over the one before it, which it overlaps.
 */
function project(
  fps: Fps,
  clips: Clip[],
  extras: {
    broll?: Clip;
    titles?: { start: number; frames: number }[];
    grade?: Grade;
    look?: Grade;
    lookEnd?: number;
    punch?: Partial<Record<number, { scale: number; x: number; y: number }>>;
    dissolve?: { clip: number; frames: number };
  } = {},
) {
  const seconds = (frames: number) =>
    String(Math.round(((frames * fps.den) / fps.num) * 1e6) / 1e6);
  const end = Math.max(...clips.map((clip) => clip.start + clip.frames));
  const timing = (clip: Clip) =>
    `data-start="${seconds(clip.start)}" data-duration="${seconds(clip.frames)}" data-media-start="${clip.mediaStart}"`;
  const grade = extras.grade
    ? ` data-color-grading="${JSON.stringify(extras.grade).replaceAll('"', "&quot;")}"`
    : "";
  const transition = (index: number) => {
    const { dissolve } = extras;
    const edge =
      dissolve?.clip === index
        ? "in"
        : dissolve?.clip === index + 1
          ? "out"
          : null;
    if (!dissolve || !edge) return "";
    return transitionAttributes(
      edge,
      { kind: "dissolve", duration: dissolve.frames, alignment: "center" },
      edge === "out",
      fps,
    )
      .map(([name, value]) => (value === null ? "" : ` ${name}="${value}"`))
      .join("");
  };
  const pictures = clips.map((clip, index) => {
    const punch = extras.punch?.[index];
    return `<video id="v${index}" src="${clip.src}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain${punch ? `;scale:${punch.scale}" data-x="${punch.x}" data-y="${punch.y}" data-hf-edit-base-x="0" data-hf-edit-base-y="0` : ""}" ${timing(clip)} data-track-index="0"${grade}${transition(index)} muted></video>`;
  });
  const voice = clips[0]!;
  if (extras.broll)
    pictures.push(
      `<video id="broll" src="${extras.broll.src}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain" ${timing(extras.broll)} data-track-index="1" muted></video>`,
    );
  for (const [index, title] of (extras.titles ?? []).entries())
    pictures.push(
      `<div id="title-${index}" class="clip" data-start="${seconds(title.start)}" data-duration="${seconds(title.frames)}" data-track-index="2"${titleAttributes(
        defaultTitle(fps),
        fps,
      )
        .map(([name, value]) => (value === null ? "" : ` ${name}="${value}"`))
        .join("")}>${index ? "Alex Rivera<br>Producer" : "Alex Rivera"}</div>`,
    );
  if (extras.look)
    pictures.push(
      `<div id="look" class="clip" data-start="0" data-duration="${seconds(extras.lookEnd ?? end)}" data-track-index="3" data-cutroom-adjustment data-color-grading="${JSON.stringify(extras.look).replaceAll('"', "&quot;")}"></div>`,
    );
  return `<!doctype html>
<html lang="en"><head><meta charset="UTF-8">
<style>* { box-sizing: border-box; } html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; } body { background: #111111; } .stage { position: relative; width: 100%; height: 100%; overflow: hidden; }</style>${extras.titles ? titleStyle([]) : ""}${extras.dissolve ? transitionStyle() : ""}</head>
<body><main id="main" data-composition-id="main" data-no-timeline data-width="${WIDTH}" data-height="${HEIGHT}" data-duration="0" class="stage">
${pictures.join("\n")}
<audio id="voice" src="${voice.src}" ${timing(voice)} data-track-index="1"></audio>
<audio id="bed" src="bed.wav" data-start="0" data-duration="${seconds(end)}" data-track-index="2" data-volume="0.5"></audio>
</main></body></html>`;
}

/**
 * The browser-free export of every frame must match frame capture: the same source frame in
 * every output frame, the same colours, and the same sound at the same samples.
 *
 * Pixel tolerance: capture reads each source frame through a JPEG extraction and a JPEG
 * screenshot, so its frames carry about 1.5/255 of mean error that FFmpeg's direct frames do not
 * (on the interview, direct frames are 48 dB from the source and captured ones 34 dB). A wrong
 * matrix, range, scale or offset moves frames by 5/255 or more, and a wrong frame by far more.
 */
async function expectParity(
  direct: string,
  capture: string,
  frames: number,
  drawn: (frame: number) => Drawn | undefined = () => undefined,
  titled: (frame: number) => boolean = () => false,
) {
  const [a, b] = await Promise.all([decode(direct), decode(capture)]);
  const size = WIDTH * HEIGHT * 3;
  expect(a.length / size).toBe(frames);
  expect(b.length / size).toBe(frames);
  for (let frame = 0; frame < frames; frame++) {
    const x = a.subarray(frame * size, (frame + 1) * size);
    const y = b.subarray(frame * size, (frame + 1) * size);
    expect(frameNumber(x, drawn(frame)), `frame ${frame}`).toBe(
      frameNumber(y, drawn(frame)),
    );
    const bias = [0, 0, 0];
    let difference = 0;
    for (let i = 0; i < size; i++) {
      bias[i % 3]! += x[i]! - y[i]!;
      difference += Math.abs(x[i]! - y[i]!);
    }
    expect(difference / size, `frame ${frame} difference`).toBeLessThan(4);
    for (const channel of bias)
      expect(
        Math.abs(channel / (size / 3)),
        `frame ${frame} bias`,
      ).toBeLessThan(1.5);
    if (!titled(frame)) continue;
    // The title is a small part of the frame, so its box gets limits of its own: a title
    // a stop off moves the box by about 14/255, and capture's noise by less than 3/255.
    const box = [0, 0, 0];
    let boxDifference = 0;
    for (let row = TITLE_BOX.top; row < TITLE_BOX.bottom; row++)
      for (
        let i = (row * WIDTH + TITLE_BOX.left) * 3;
        i < (row * WIDTH + TITLE_BOX.right) * 3;
        i++
      ) {
        box[i % 3]! += x[i]! - y[i]!;
        boxDifference += Math.abs(x[i]! - y[i]!);
      }
    const samples =
      (TITLE_BOX.right - TITLE_BOX.left) * (TITLE_BOX.bottom - TITLE_BOX.top);
    expect(
      boxDifference / (3 * samples),
      `frame ${frame} title difference`,
    ).toBeLessThan(5);
    for (const channel of box)
      expect(
        Math.abs(channel / samples),
        `frame ${frame} title bias`,
      ).toBeLessThan(2.5);
  }
  const [heard, reference] = await Promise.all([sound(direct), sound(capture)]);
  expect(heard.length).toBe(reference.length);
  let signal = 0;
  let noise = 0;
  for (let i = 0; i < reference.length; i++) {
    signal += reference[i]! ** 2;
    noise += (heard[i]! - reference[i]!) ** 2;
  }
  // Two AAC encodes of the same mix differ by about -40 dB; one sample of lag on the chirp costs far more.
  expect(10 * Math.log10(signal / noise)).toBeGreaterThan(30);
}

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

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "repeated direct exports restore verified source parts and miss when source or quality changes",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-source-cache-"));
    const projectDir = join(root, "project");
    const cache = join(root, "frames");
    const scratchDir = join(root, "scratch");
    const workers = createRenderWorkers({
      scratchDir,
      frameCache: { dir: cache, maxBytes: 1024 ** 2 },
    });
    const uncached = createRenderWorkers({
      scratchDir: join(root, "uncached"),
      frameCache: { dir: join(root, "disabled"), maxBytes: 0 },
    });
    const blockedCache = join(root, "blocked");
    await writeFile(blockedCache, "This file blocks the cache directory.");
    const unavailable = createRenderWorkers({
      scratchDir: join(root, "unavailable"),
      frameCache: { dir: blockedCache, maxBytes: 1024 ** 2 },
    });
    const fps = { num: 30, den: 1 };
    const original = join(projectDir, "source.mp4");
    const alternate = join(projectDir, "replacement.mp4");
    const run = async (
      filename: string,
      quality: "standard" | "high" = "standard",
      active = workers,
    ) => {
      const outputPath = join(root, filename);
      const state = active.start(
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
    };
    const entries = async () =>
      (await readdir(cache)).filter((name) =>
        /^cutroom-source-v\d+-.*\.mp4$/.test(name),
      );

    try {
      await mkdir(projectDir);
      await source(original, "640x360", "30", BT709, true);
      await writeFile(
        join(projectDir, "index.html"),
        project(fps, [
          { src: "source.mp4", start: 0, frames: 15, mediaStart: 0.3 },
        ]).replace(/^<audio id="bed".*$/m, ""),
      );
      const first = await run("first.mp4");
      const [name] = await entries();
      expect(name).toBeDefined();
      const path = join(cache, name!);
      const old = new Date(1_000);
      await utimes(path, old, old);
      const before = await stat(path);
      const repeat = await run("repeat.mp4");
      const after = await stat(path);
      expect(after.ino).toBe(before.ino);
      expect(after.mtimeMs).toBeGreaterThan(before.mtimeMs);
      expect(await entries()).toEqual([name!]);
      expect(await decode(repeat)).toEqual(await decode(first));
      expect(await sound(repeat)).toEqual(await sound(first));

      await truncate(path, Math.floor(after.size / 2));
      const repaired = await run("repaired.mp4");
      expect((await stat(path)).size).toBe(after.size);
      expect(await decode(repaired)).toEqual(await decode(first));

      const high = await run("high.mp4", "high");
      expect(await entries()).toHaveLength(2);
      expect(await decode(high)).not.toEqual(await decode(first));

      const originalTime = await stat(original);
      await source(alternate, "640x360", "30", `hue=h=180,${BT709}`, true);
      await utimes(alternate, originalTime.atime, originalTime.mtime);
      await rename(alternate, original);
      const replacement = await run("replacement.mp4");
      expect(await entries()).toHaveLength(3);
      expect(await decode(replacement)).not.toEqual(await decode(first));

      const independent = await run("uncached.mp4", "standard", uncached);
      expect(await decode(independent)).toEqual(await decode(replacement));
      expect(await sound(independent)).toEqual(await sound(replacement));
      expect(await readdir(join(root, "disabled"))).toEqual([]);

      const blocked = await run("blocked.mp4", "standard", unavailable);
      expect(await decode(blocked)).toEqual(await decode(replacement));
    } finally {
      await Promise.all([
        workers.cancelAll(),
        uncached.cancelAll(),
        unavailable.cancelAll(),
      ]);
      await rm(root, { recursive: true, force: true });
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
  "plain footage exports straight from the source with the frames, colours and sound frame capture gives",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-direct-"));
    const scratchDir = `${root}-scratch`;
    const direct = createRenderWorkers({ scratchDir });
    // Where the probe finds no GPU, as in CI, these encode with libx264 too.
    const gpu = createRenderWorkers({ scratchDir, gpu: probeNvenc });
    const nvenc = (await probeNvenc()) ? "h264_nvenc" : "libx264";
    const capture = createRenderWorkers({ scratchDir, directExport: false });
    try {
      await Promise.all([
        // 29.97 BT.709 at the timeline's size, with sound.
        source(join(root, "ntsc.mp4"), "640x360", "30000/1001", BT709, true),
        // 25 fps untagged SD, which Chromium draws as BT.601.
        source(join(root, "sd.mp4"), "640x360", "25", UNTAGGED),
        // 59.94 BT.709 at twice the size.
        source(join(root, "hd.mp4"), "1280x720", "60000/1001", BT709),
        // 23.976 untagged at half the size.
        source(join(root, "small.mp4"), "320x180", "24000/1001", UNTAGGED),
        // 29.97 BT.709, darkened below its frame number.
        source(
          join(root, "dark.mp4"),
          "640x360",
          "30000/1001",
          `drawbox=x=0:y=${BAND}:w=${WIDTH}:h=${HEIGHT - BAND}:color=black@0.15:t=fill,${BT709}`,
        ),
        command([
          "ffmpeg",
          ...["-v", "error", "-f", "lavfi", "-i"],
          "aevalsrc=0.2*sin(2*PI*(150*t+40*t*t)):s=48000:c=stereo:d=6",
          join(root, "bed.wav"),
        ]),
      ]);
      const cases = [
        {
          fps: { num: 30000, den: 1001 },
          clips: [
            { src: "ntsc.mp4", start: 0, frames: 40, mediaStart: 1.2 },
            { src: "sd.mp4", start: 40, frames: 35, mediaStart: 0.52 },
            { src: "hd.mp4", start: 75, frames: 30, mediaStart: 2 },
          ],
          ranges: [null, { start: 20, end: 90 }],
          renderer: "direct",
        },
        {
          // Graded footage and b-roll under both titles draw from source, the first title
          // running from the b-roll onto the footage, and a look over everything grades the
          // titles with them. The second title, on two lines, sits on a punch-in. Chromium captures the titles.
          fps: { num: 30000, den: 1001 },
          clips: [
            { src: "ntsc.mp4", start: 0, frames: 40, mediaStart: 1.2 },
            { src: "sd.mp4", start: 40, frames: 35, mediaStart: 0.52 },
          ],
          broll: { src: "hd.mp4", start: 10, frames: 15, mediaStart: 3 },
          grade: { adjust: { exposure: 0.2, contrast: 0.1 } },
          // Half a stop down greys the white title, so a title the look missed stands out, and
          // leaves the frame number's white cells bright enough to read.
          look: {
            adjust: { exposure: -0.5, temperature: 0.3, saturation: -0.2 },
          },
          // The look ends partway through the second title, so its later frames lay the title
          // over the footage without a grade above it.
          lookEnd: 57,
          // Moved so the scaled frame number, lowest bit included, stays in frame.
          punch: { 1: { scale: 1.15, x: 30, y: 20 } },
          titles: [
            { start: 20, frames: 17 },
            { start: 50, frames: 15 },
          ],
          ranges: [null, { start: 5, end: 60 }],
          renderer: "layered",
        },
        {
          fps: { num: 24000, den: 1001 },
          clips: [
            { src: "ntsc.mp4", start: 0, frames: 36, mediaStart: 0.7 },
            { src: "small.mp4", start: 36, frames: 36, mediaStart: 1 },
          ],
          ranges: [null],
          renderer: "direct",
        },
        {
          // A dissolve from a graded punch-in into a darker, graded punch-in, under a look. Each
          // side keeps its own grade and placement, and the look grades the blend. The darker
          // cut is 15% dimmer below its frame number, so a ramp a frame off differs by about
          // 7/255. Darker, frame capture's own bias under the look neared 1.5/255 with CI's
          // FFmpeg. The second range starts inside the dissolve.
          fps: { num: 30000, den: 1001 },
          clips: [
            { src: "ntsc.mp4", start: 0, frames: 41, mediaStart: 1.2 },
            { src: "dark.mp4", start: 32, frames: 43, mediaStart: 0.5 },
          ],
          grade: { adjust: { exposure: 0.2, contrast: 0.1 } },
          look: { adjust: { temperature: 0.3, saturation: -0.2 } },
          punch: {
            0: { scale: 1.1, x: 16, y: 12 },
            1: { scale: 1.2, x: 48, y: 28 },
          },
          dissolve: { clip: 1, frames: 9 },
          ranges: [null, { start: 36, end: 60 }],
          renderer: "direct",
        },
      ] as const;
      const vendor = join(root, "assets", "vendor");
      await mkdir(vendor, { recursive: true });
      await copyFile(
        fileURLToPath(import.meta.resolve("gsap/dist/gsap.min.js")),
        join(vendor, "gsap.min.js"),
      );
      let exported = 0;
      for (const testCase of cases) {
        const { fps, clips, ranges } = testCase;
        const html = project(fps, [...clips], {
          broll: "broll" in testCase ? testCase.broll : undefined,
          titles: "titles" in testCase ? [...testCase.titles] : undefined,
          grade: "grade" in testCase ? testCase.grade : undefined,
          look: "look" in testCase ? testCase.look : undefined,
          lookEnd: "lookEnd" in testCase ? testCase.lookEnd : undefined,
          punch: "punch" in testCase ? testCase.punch : undefined,
          dissolve: "dissolve" in testCase ? testCase.dissolve : undefined,
        });
        if (testCase.renderer === "layered") {
          // Both ways of laying a title over its footage: under a look and without one.
          const plan = planDirectExport(html, fps, null);
          if ("reason" in plan) throw new Error(plan.reason);
          const titled = plan.segments.flatMap((run) =>
            run.kind === "source" && run.overlays ? [!!run.overTitle] : [],
          );
          expect(titled).toContain(true);
          expect(titled).toContain(false);
        }
        await writeFile(
          join(root, "index.html"),
          testCase.renderer === "layered"
            ? html.replace(
                "</head>",
                '<script src="assets/vendor/gsap.min.js"></script></head>',
              )
            : html,
        );
        for (const range of ranges) {
          const outputs = [];
          for (const [workers, renderer, encoder] of [
            [capture, "capture", undefined],
            [direct, testCase.renderer, "libx264"],
            [gpu, testCase.renderer, nvenc],
          ] as const) {
            const filename = `export-${exported++}.mp4`;
            const state = workers.start(
              {
                project: { id: "direct", dir: root },
                outputPath: join(root, filename),
                format: "mp4",
                fps,
                quality: "high",
                jobId: filename,
              },
              { filename, directory: root, range },
            );
            const deadline = Date.now() + 90_000;
            while (state.status === "rendering" && Date.now() < deadline)
              await Bun.sleep(50);
            expect(state.error).toBeUndefined();
            expect(state.renderer).toBe(renderer);
            expect(state.encoder).toBe(encoder);
            outputs.push(state.outputPath);
          }
          const end = Math.max(
            ...clips.map((clip) => clip.start + clip.frames),
          );
          const titles = "titles" in testCase ? testCase.titles : [];
          const punch: Partial<
            Record<number, { scale: number; x: number; y: number }>
          > = "punch" in testCase ? testCase.punch : {};
          const dissolve = "dissolve" in testCase ? testCase.dissolve : null;
          // The cut whose frame number a frame shows: the one on top, or the one more than half
          // opaque in a dissolve, whose odd length keeps every cell clear of the threshold.
          const shown = (at: number) => {
            const top = clips.findLastIndex(
              (clip) => at >= clip.start && at < clip.start + clip.frames,
            );
            const fading = at - (clips[top]?.start ?? 0);
            return dissolve?.clip === top && 2 * fading < dissolve.frames
              ? top - 1
              : top;
          };
          for (const output of outputs.slice(1))
            await expectParity(
              output,
              outputs[0]!,
              range ? range.end - range.start : end,
              (frame) => {
                // Read a punched-in cut's frame number where its scale moved the counter.
                const moved = punch[shown(frame + (range?.start ?? 0))];
                return moved === undefined
                  ? undefined
                  : (x, y) => [
                      WIDTH / 2 + moved.scale * (x - WIDTH / 2) + moved.x,
                      HEIGHT / 2 + moved.scale * (y - HEIGHT / 2) + moved.y,
                    ];
              },
              (frame) => {
                const at = frame + (range?.start ?? 0);
                return titles.some(
                  (title) =>
                    at >= title.start && at < title.start + title.frames,
                );
              },
            );
        }
      }
    } finally {
      await Promise.all([
        direct.cancelAll(),
        gpu.cancelAll(),
        capture.cancelAll(),
      ]);
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  // Twenty-one exports, seven of them capturing up to 105 frames in Chromium.
  420_000,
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
      // The grade on the clip, then the same grade as a look over it.
      for (const [index, extras] of [
        { grade: rescue },
        { look: rescue },
      ].entries()) {
        await writeFile(join(root, "index.html"), project(fps, clips, extras));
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

/** A 40-frame white clip with titles at frames 5 and 25 and no voice, written into `root`. */
async function titledProject(root: string, fps: Fps) {
  await command([
    "ffmpeg",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `color=white:size=${WIDTH}x${HEIGHT}:rate=30`,
    "-frames:v",
    "40",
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
    "2",
    join(root, "bed.wav"),
  ]);
  const html = project(
    fps,
    [{ src: "picture.mp4", start: 0, frames: 40, mediaStart: 0 }],
    {
      titles: [
        { start: 5, frames: 6 },
        { start: 25, frames: 6 },
      ],
    },
  ).replace(/<audio id="voice"[^>]*><\/audio>/, "");
  await writeFile(join(root, "index.html"), html);
}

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

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a scene's GSAP animation plays over footage in an MP4 drawn from the source",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-scene-motion-"));
    const scratchDir = `${root}-scratch`;
    const workers = createRenderWorkers({ scratchDir });
    const fps = { num: 30, den: 1 };
    const filename = "export.mp4";
    try {
      await titledProject(root, fps);
      await mkdir(join(root, "assets", "vendor"), { recursive: true });
      await copyFile(
        fileURLToPath(import.meta.resolve("gsap/dist/gsap.min.js")),
        join(root, "assets", "vendor", "gsap.min.js"),
      );
      const html = (await readFile(join(root, "index.html"), "utf8"))
        .replace(/<div id="t\d+"[^]*?<\/div>/g, "")
        .replace(
          "</head>",
          '<script src="assets/vendor/gsap.min.js"></script></head>',
        )
        .replace(
          "</main>",
          `<div id="wipe" class="clip" data-composition-id="wipe" data-composition-src="wipe.html" data-start="${10 / 30}" data-duration="${20 / 30}" data-track-index="2" data-width="${WIDTH}" data-height="${HEIGHT}"></div></main>`,
        );
      await writeFile(join(root, "index.html"), html);
      await writeFile(
        join(root, "wipe.html"),
        `<template><div data-composition-id="wipe" data-width="${WIDTH}" data-height="${HEIGHT}"><div id="cover" style="position:absolute;inset:0;background:#000"></div></div>
<script>
const wipe = gsap.timeline({ paused: true });
wipe.fromTo("#cover", { opacity: 0 }, { opacity: 1, duration: ${10 / 30}, ease: "none" }, 0);
window.__timelines ??= {};
window.__timelines.wipe = wipe;
</script></template>`,
      );
      const state = workers.start(
        {
          project: { id: "scene-motion", dir: root },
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
      expect(state.captureNotes ?? []).toEqual([]);
      const decoded = await decode(state.outputPath);
      const frameSize = WIDTH * HEIGHT * 3;
      const shade = (frame: number) => decoded[frame * frameSize]!;
      expect(shade(10)).toBeGreaterThan(245);
      expect(Math.abs(shade(15) - 128)).toBeLessThan(12);
      expect(shade(25)).toBeLessThan(10);
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  120_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a title that fails to capture beside the encode falls back to frame capture",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-title-failure-"));
    const scratchDir = `${root}-scratch`;
    const workers = createRenderWorkers({
      scratchDir,
      workerPath: join(import.meta.dir, "fixtures/broken-title-worker.ts"),
    });
    const fps = { num: 30, den: 1 };
    const filename = "export.mp4";
    try {
      await titledProject(root, fps);
      const state = workers.start(
        {
          project: { id: "title-failure", dir: root },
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
      expect(state.status).toBe("complete");
      expect(state.renderer).toBe("capture");
      expect(state.captureNotes).toEqual([
        {
          start: 0,
          end: 40,
          reason: expect.stringMatching(
            /^Could not capture ".+" on a transparent layer$/,
          ),
        },
      ]);
      const decoded = await decode(state.outputPath);
      expect(decoded.length).toBe(WIDTH * HEIGHT * 3 * 40);
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  120_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a title browser that stalls starting beside the encode fails the export as it would alone",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-title-stall-"));
    const scratchDir = `${root}-scratch`;
    const workers = createRenderWorkers({
      scratchDir,
      workerPath: join(import.meta.dir, "fixtures/stalled-title-worker.ts"),
      startupTimeoutMs: 3_000,
    });
    const fps = { num: 30, den: 1 };
    const filename = "export.mp4";
    try {
      await titledProject(root, fps);
      const state = workers.start(
        {
          project: { id: "title-stall", dir: root },
          outputPath: join(root, filename),
          format: "mp4",
          fps,
          quality: "high",
          jobId: filename,
        },
        { filename, directory: root, range: null },
      );
      // The untitled parts encode, then the titled ones wait on a title that never starts.
      const deadline = Date.now() + 60_000;
      while (state.status === "rendering" && Date.now() < deadline)
        await Bun.sleep(50);
      expect(state.status).toBe("failed");
      expect(state.error).toContain("browsers made no progress starting");
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  90_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a title starting a frame before a cut keeps the export on NVENC, and a fallback says why",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-short-part-"));
    const scratchDir = `${root}-scratch`;
    // Forced on: where NVENC is missing, as in CI, the export falls back to libx264 and says why.
    const gpu = createRenderWorkers({ scratchDir, gpu: async () => true });
    const nvenc = await probeNvenc();
    const fps = { num: 30, den: 1 };
    try {
      await Promise.all([
        source(join(root, "a.mp4"), "640x360", "30", BT709, true),
        source(join(root, "b.mp4"), "640x360", "30", BT709),
        command([
          "ffmpeg",
          ...["-v", "error", "-f", "lavfi", "-i"],
          "aevalsrc=0.2*sin(2*PI*(150*t+40*t*t)):s=48000:c=stereo:d=4",
          join(root, "bed.wav"),
        ]),
      ]);
      // The title's first frame is the last of the first clip, a part of its own: NVENC refused
      // its one-frame GOP, and libx264 encoded the whole export again.
      await writeFile(
        join(root, "index.html"),
        project(
          fps,
          [
            { src: "a.mp4", start: 0, frames: 60, mediaStart: 0 },
            { src: "b.mp4", start: 60, frames: 60, mediaStart: 1 },
          ],
          { titles: [{ start: 59, frames: 30 }] },
        ),
      );
      const state = gpu.start(
        {
          project: { id: "short-part", dir: root },
          outputPath: join(root, "short-part.mp4"),
          format: "mp4",
          fps,
          quality: "standard",
          jobId: "short-part",
        },
        { filename: "short-part.mp4", directory: root, range: null },
      );
      while (state.status === "rendering") await Bun.sleep(50);
      expect(state.error).toBeUndefined();
      expect(state.renderer).toBe("layered");
      expect(state.encoder).toBe(nvenc ? "h264_nvenc" : "libx264");
      if (nvenc) expect(state.gpuFailure).toBeUndefined();
      else expect(state.gpuFailure).toBeString();
    } finally {
      await gpu.cancelAll();
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  90_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "blur and highlight still capture the whole frame, and zooms and a graded dissolve draw from the source",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-effects-"));
    const scratchDir = `${root}-scratch`;
    const direct = createRenderWorkers({ scratchDir });
    // Forced on: where NVENC is missing, as in CI, the export fails with it and runs again on libx264.
    // So only a machine with NVENC checks that a mixed export chooses it; CI checks the fallback.
    const gpu = createRenderWorkers({ scratchDir, gpu: async () => true });
    const nvenc = (await probeNvenc()) ? "h264_nvenc" : "libx264";
    const capture = createRenderWorkers({ scratchDir, directExport: false });
    const fps = { num: 60, den: 1 };
    const range = { start: 0, end: 240 };
    const settings = emptyTimelineSettings();
    try {
      await Promise.all([
        source(join(root, "a.mp4"), "640x360", "60", BT709, true),
        source(join(root, "b.mp4"), "640x360", "60", BT709),
        command([
          "ffmpeg",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "aevalsrc=0.15*sin(2*PI*(180*t+30*t*t)):s=48000:c=stereo:d=4",
          join(root, "bed.wav"),
        ]),
      ]);
      const base = parseComposition(
        project(
          fps,
          [
            { src: "a.mp4", start: 0, frames: 120, mediaStart: 0 },
            { src: "b.mp4", start: 120, frames: 120, mediaStart: 1 },
          ],
          { titles: [{ start: 170, frames: 15 }] },
        )
          .replace('data-duration="0"', 'data-duration="0" data-fps="60"')
          .replace(
            'data-track-index="2" data-volume=',
            'data-track-index="4" data-volume=',
          ),
        settings,
      );
      const origins = new Map<string, ClipOrigin>();
      const box = { x: 0.2, y: 0.2, width: 0.6, height: 0.6 };
      // 2.5x, where mapping pixel indices instead of pixel centres moves the picture 0.75 px.
      const zoomBox = { x: 0.3, y: 0.25, width: 0.4, height: 0.4 };
      const timeline = applyAll(
        base.timeline,
        CommandSchema.array().parse([
          {
            type: "setClip",
            clipId: "v0",
            grade: { adjust: { exposure: 0.2, contrast: 0.1 } },
          },
          // The zoom layer draws between v0's grade and the look.
          {
            type: "setLook",
            grade: { adjust: { contrast: 0.35, saturation: 0.25 } },
          },
          // The incoming clip's own zoom eases in through the dissolve.
          {
            type: "setClip",
            clipId: "v1",
            region: {
              effect: "zoom",
              box: { x: 0.04, y: 0.06, width: 0.9, height: 0.9 },
            },
          },
          {
            type: "setTransition",
            from: "v0",
            to: "v1",
            transition: { duration: 24 },
          },
          {
            type: "insert",
            track: 3,
            at: 20,
            clip: {
              kind: "adjustment",
              id: "zoom",
              duration: 30,
              region: { effect: "zoom", box: zoomBox, in: 6, out: 6 },
            },
          },
          {
            type: "insert",
            track: 3,
            at: 55,
            clip: {
              kind: "adjustment",
              id: "blur",
              duration: 15,
              region: { effect: "blur", box, blur: 9 },
            },
          },
          {
            type: "insert",
            track: 3,
            at: 80,
            clip: {
              kind: "adjustment",
              id: "highlight",
              duration: 15,
              region: { effect: "highlight", box, dim: 0.45 },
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
      const html = patchComposition(base, timeline, origins);
      const plan = planDirectExport(html, fps, range);
      if ("reason" in plan) throw new Error(plan.reason);
      expect(plan.segments.filter(({ kind }) => kind === "capture")).toEqual([
        {
          kind: "capture",
          start: 55,
          end: 70,
          reason: 'Blur on "blur" reads underlying footage',
        },
        {
          kind: "capture",
          start: 80,
          end: 95,
          reason: 'Highlight on "highlight" affects underlying footage',
        },
      ]);
      // The zoom layer's run eases in, holds where the box fills the frame, and eases out.
      const zoomed = plan.segments.find(({ start }) => start === 20);
      expect(zoomed).toMatchObject({ kind: "source", end: 50 });
      const zoom = zoomed?.kind === "source" ? zoomed.zoom : undefined;
      expect(zoom?.map(({ scale }) => scale)).toContain(
        Number((1 / zoomBox.width).toFixed(6)),
      );
      const dissolve = { start: 108, frames: 24 };
      const under = [{ src: "a.mp4", grade: {} }];
      expect(plan.segments.find(({ start }) => start === 108)).toMatchObject({
        end: 120,
        src: "b.mp4",
        dissolve,
        under,
      });
      // The incoming clip's zoom starts with the clip, halfway through the dissolve.
      expect(plan.segments.find(({ start }) => start === 120)).toMatchObject({
        end: 132,
        src: "b.mp4",
        zoom: expect.any(Array),
        dissolve,
      });
      expect(
        planDirectExport(
          html.replace("perspective:1000px", "perspective:900px"),
          fps,
          range,
        ),
      ).toHaveProperty("reason");
      expect(
        planDirectExport(
          html.replace(
            "</head>",
            "<style>@keyframes cutroom-dissolve-in{to{opacity:.2}}</style></head>",
          ),
          fps,
          range,
        ),
      ).toHaveProperty("reason");
      await writeFile(join(root, "index.html"), html);
      // A grade moves each pixel alone, but the zoom blends neighbours, so a look folded into
      // v0's grade before the zoom moved edges by up to 207/255. Unzoomed v0 still folds.
      const prepared = await prepareDirectExport(
        plan,
        root,
        "index.html",
        join(scratchDir, "prepared"),
        fps,
        new AbortController().signal,
      );
      if ("reason" in prepared) throw new Error(prepared.reason);
      const lookups = (start: number) => {
        const piece = prepared.pieces.find((piece) => piece.start === start);
        return (
          (piece?.cubes.length ?? 0) + (piece?.adjustmentCubes.length ?? 0)
        );
      };
      expect([lookups(0), lookups(20)]).toEqual([1, 2]);
      const outputs = [];
      for (const [workers, renderer, encoder] of [
        [capture, "capture", undefined],
        [direct, "mixed", "libx264"],
        [gpu, "mixed", nvenc],
      ] as const) {
        const filename = `effects-${outputs.length}.mp4`;
        const state = workers.start(
          {
            project: { id: "effects", dir: root },
            outputPath: join(root, filename),
            format: "mp4",
            fps,
            quality: "high",
            jobId: filename,
          },
          { filename, directory: root, range },
        );
        while (state.status === "rendering") await Bun.sleep(50);
        expect(state.error).toBeUndefined();
        expect(state.renderer).toBe(renderer);
        expect(state.encoder).toBe(encoder);
        // libx264 signs every part it encodes, and the join keeps each part's bytes.
        if (encoder)
          expect(
            (await readFile(state.outputPath!)).includes("x264 - core"),
          ).toBe(encoder === "libx264");
        outputs.push(state.outputPath);
      }
      const [referencePath, cpuPath] = outputs;
      await expectParity(cpuPath!, referencePath!, range.end);
      const [reference, ...mixed] = await Promise.all(outputs.map(decode));
      const [cpu] = mixed;
      // Mapping pixel indices instead of pixel centres moved the 2.5x hold 0.75 px up and left,
      // which doubled its difference from capture: 1.2/255 against 0.55.
      const size = WIDTH * HEIGHT * 3;
      let held = 0;
      for (let i = 26 * size; i < 45 * size; i++)
        held += Math.abs(cpu![i]! - reference![i]!);
      expect(held / (19 * size)).toBeLessThan(0.9);
      const [referenceAudio, ...mixedAudio] = await Promise.all(
        outputs.map(sound),
      );
      expect(reference!.length).toBe(range.end * WIDTH * HEIGHT * 3);
      const power = (samples: Float32Array) =>
        samples.reduce((sum, sample) => sum + sample ** 2, 0);
      for (const [index, picture] of mixed.entries()) {
        expect(picture!.length).toBe(reference!.length);
        const max = [0, 0, 0];
        const mean = [0, 0, 0];
        for (let i = 0; i < reference!.length; i++) {
          const channel = i % 3;
          const error = Math.abs(reference![i]! - picture![i]!);
          mean[channel]! += error;
          max[channel] = Math.max(max[channel]!, error);
        }
        for (const error of mean)
          expect(error / (reference!.length / 3)).toBeLessThan(4);
        const audio = mixedAudio[index]!;
        expect(audio.length).toBe(referenceAudio!.length);
        const audioDb = 10 * Math.log10(power(audio) / power(referenceAudio!));
        expect(Math.abs(audioDb)).toBeLessThanOrEqual(0.1);
        console.info("Effect export parity", outputs[index + 1], {
          meanRgb: mean.map((sum) => sum / (reference!.length / 3)),
          maxRgb: max,
          audioDb,
        });
      }
    } finally {
      await Promise.all([
        direct.cancelAll(),
        gpu.cancelAll(),
        capture.cancelAll(),
      ]);
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  120_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "two placed pictures, side by side or one inset over the other, export from the source as frame capture draws them",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-layout-"));
    const scratchDir = `${root}-scratch`;
    const direct = createRenderWorkers({ scratchDir });
    const capture = createRenderWorkers({ scratchDir, directExport: false });
    try {
      await source(
        join(root, "ntsc.mp4"),
        "640x360",
        "30000/1001",
        BT709,
        true,
      );
      await command([
        "ffmpeg",
        ...["-v", "error", "-i", join(root, "ntsc.mp4"), "-vf"],
        `select=eq(n\\,50),format=rgb24,${UNTAGGED_RGB}`,
        ...["-frames:v", "1", join(root, "still.png")],
      ]);
      const fps = { num: 30000, den: 1001 };
      const seconds = (frames: number) =>
        String(Math.round(((frames * fps.den) / fps.num) * 1e6) / 1e6);
      const box =
        "position:absolute;inset:0;width:100%;height:100%;object-fit:contain";
      const position = (x: number, y: number) =>
        ` data-x="${x}" data-y="${y}" data-hf-edit-base-x="0" data-hf-edit-base-y="0"`;
      // The screen on the left half, the camera's middle on the right; or the screen whole with
      // the camera's middle in a third-size box near the lower right corner.
      const left = { attributes: position(-160, 0), style: ";scale:0.5" };
      const right = {
        attributes: position(160, 0),
        style: ";clip-path:inset(0px 160px 0px 160px)",
      };
      const inset = {
        attributes: position(226, 106),
        style: ";clip-path:inset(0px 80px 0px 80px);scale:0.333333",
      };
      const whole = { attributes: "", style: "" };
      const dissolve = (edge: "in" | "out") =>
        transitionAttributes(
          edge,
          { kind: "dissolve", duration: 8, alignment: "center" },
          edge === "out",
          fps,
        )
          .map(([name, value]) => (value === null ? "" : ` ${name}="${value}"`))
          .join("");
      const video = (
        id: string,
        track: number,
        start: number,
        end: number,
        { attributes, style }: { attributes: string; style: string },
        extra = "",
      ) =>
        `<video id="${id}" src="ntsc.mp4" muted style="${box}${style}" data-start="${seconds(start)}" data-duration="${seconds(end - start)}" data-media-start="${seconds(start)}" data-track-index="${track}"${attributes}${extra}></video>`;
      const end = 56;
      const clips = [
        video("s0", 0, 0, 12, left),
        video("c0", 1, 0, 12, right),
        video("s1", 0, 12, 36, whole),
        video("c1", 1, 12, 24, inset),
        `<img id="still" class="clip" src="still.png" style="${box};scale:0.3" data-start="${seconds(24)}" data-duration="${seconds(12)}" data-track-index="1"${position(-200, 110)}>`,
        // From side by side into the inset, the camera dissolving over its cut.
        video("s3", 0, 36, 46, left),
        video("s4", 0, 46, end, whole),
        video("c3", 1, 36, 50, right, dissolve("out")),
        video("c4", 1, 42, end, inset, dissolve("in")),
      ];
      const html = `<!doctype html>
<html lang="en"><head><meta charset="UTF-8">
<style>* { box-sizing: border-box; } html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; } body { background: #111111; } .stage { position: relative; width: 100%; height: 100%; overflow: hidden; }</style>${transitionStyle()}</head>
<body><main id="main" data-composition-id="main" data-no-timeline data-width="${WIDTH}" data-height="${HEIGHT}" data-duration="0" class="stage">
${clips.join("\n")}
<audio id="voice" src="ntsc.mp4" data-start="0" data-duration="${seconds(end)}" data-track-index="2"></audio>
</main></body></html>`;
      const plan = planDirectExport(html, fps, null);
      if ("reason" in plan) throw new Error(plan.reason);
      expect(
        plan.segments.map((segment) =>
          segment.kind === "source" ? 1 + (segment.under?.length ?? 0) : 0,
        ),
      ).toEqual([2, 2, 2, 2, 3, 3, 2]);
      await writeFile(join(root, "index.html"), html);
      const outputs = [];
      for (const [workers, renderer] of [
        [capture, "capture"],
        [direct, "direct"],
      ] as const) {
        const filename = `${renderer}.mp4`;
        const state = workers.start(
          {
            project: { id: "layout", dir: root },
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
      // The frame number reads from the screen, which the camera beside or over it never hides.
      await expectParity(outputs[1]!, outputs[0]!, end, (frame) =>
        frame < 12 || (frame >= 36 && frame < 46)
          ? placedAt(-160, 0, 0.5, 0)
          : undefined,
      );
    } finally {
      await Promise.all([direct.cancelAll(), capture.cancelAll()]);
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  300_000,
);

/** The browser's CSS: translate, then rotate, then scale, about the frame's centre. */
const placedAt =
  (x: number, y: number, scale: number, degrees: number, squeeze = 1): Drawn =>
  (source, v) => {
    const u = WIDTH / 2 + (source - WIDTH / 2) * squeeze;
    const [cos, sin] = [
      Math.cos((degrees * Math.PI) / 180),
      Math.sin((degrees * Math.PI) / 180),
    ];
    const [dx, dy] = [(u - WIDTH / 2) * scale, (v - HEIGHT / 2) * scale];
    return [
      WIDTH / 2 + x + dx * cos - dy * sin,
      HEIGHT / 2 + y + dx * sin + dy * cos,
    ];
  };

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "keyframed punch-ins export from the source as frame capture draws them",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-punch-"));
    const scratchDir = `${root}-scratch`;
    const direct = createRenderWorkers({ scratchDir });
    const capture = createRenderWorkers({ scratchDir, directExport: false });
    try {
      await source(join(root, "a.mp4"), "640x360", "30", BT709, true);
      const fps = { num: 30, den: 1 };
      const motion = keyframesAttribute(
        {
          position: [
            { frame: 4, value: { x: 0, y: 0 }, ease: "linear" },
            { frame: 24, value: { x: 60, y: 40 }, ease: "linear" },
          ],
          scale: [
            { frame: 4, value: { x: 1, y: 1 }, ease: "linear" },
            { frame: 24, value: { x: 1.25, y: 1.25 }, ease: "linear" },
          ],
        },
        fps,
      )!;
      const box =
        "position:absolute;inset:0;width:100%;height:100%;object-fit:contain";
      const end = 40;
      const html = `<!doctype html>
<html lang="en"><head><meta charset="UTF-8">
<style>* { box-sizing: border-box; } html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; } body { background: #111111; } .stage { position: relative; width: 100%; height: 100%; overflow: hidden; }</style>${keyframeStyle([motion], fps)}</head>
<body><main id="main" data-composition-id="main" data-no-timeline data-width="${WIDTH}" data-height="${HEIGHT}" data-duration="0" class="stage">
<video id="a" src="a.mp4" muted style="${box}" data-start="0" data-duration="${30 / 30}" data-media-start="0" data-track-index="0" data-cutroom-keyframes="${motion}"></video>
<video id="b" src="a.mp4" muted style="${box}" data-start="1" data-duration="${10 / 30}" data-media-start="1" data-track-index="0"></video>
<audio id="voice" src="a.mp4" data-start="0" data-duration="${end / 30}" data-track-index="1"></audio>
</main></body></html>`;
      await writeFile(join(root, "index.html"), html);
      const outputs = [];
      for (const [workers, renderer] of [
        [capture, "capture"],
        [direct, "direct"],
      ] as const) {
        const filename = `${renderer}.mp4`;
        const state = workers.start(
          {
            project: { id: "punch", dir: root },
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
      await expectParity(outputs[1]!, outputs[0]!, end, (frame) => {
        if (frame >= 30) return;
        const through = Math.min(1, Math.max(0, (frame - 4) / 20));
        return placedAt(60 * through, 40 * through, 1 + 0.25 * through, 0);
      });
    } finally {
      await Promise.all([direct.cancelAll(), capture.cancelAll()]);
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  120_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "clips the inspector moved, scaled, rotated, cropped or faded, and stills, export from the source as frame capture draws them",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-placed-"));
    const scratchDir = `${root}-scratch`;
    const direct = createRenderWorkers({ scratchDir });
    const gpu = createRenderWorkers({ scratchDir, gpu: probeNvenc });
    const nvenc = (await probeNvenc()) ? "h264_nvenc" : "libx264";
    const capture = createRenderWorkers({ scratchDir, directExport: false });
    try {
      await Promise.all([
        source(join(root, "ntsc.mp4"), "640x360", "30000/1001", BT709, true),
        command([
          "ffmpeg",
          ...["-v", "error", "-f", "lavfi", "-i"],
          "aevalsrc=0.2*sin(2*PI*(150*t+40*t*t)):s=48000:c=stereo:d=6",
          join(root, "bed.wav"),
        ]),
      ]);
      // Stills of source frame 50: one at the frame's shape, one squeezed to 4:3 as a JPEG, and
      // one whose lower half is half transparent.
      const still = (output: string, filter: string, extra: string[] = []) =>
        command([
          "ffmpeg",
          ...["-v", "error", "-i", join(root, "ntsc.mp4"), "-vf"],
          `select=eq(n\\,50),${filter}`,
          ...["-frames:v", "1", ...extra, join(root, output)],
        ]);
      await Promise.all([
        still("still.png", `format=rgb24,${UNTAGGED_RGB}`),
        still("still.jpg", "scale=480:360", ["-q:v", "2"]),
        still(
          "alpha.png",
          `format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lt(Y,180),255,110)',${UNTAGGED_RGB}`,
        ),
      ]);
      const fps = { num: 30000, den: 1001 };
      const seconds = (frames: number) =>
        String(Math.round(((frames * fps.den) / fps.num) * 1e6) / 1e6);
      const box = "position:absolute;inset:0;width:100%;height:100%";
      const position = (x: number, y: number) =>
        ` data-x="${x}" data-y="${y}" data-hf-edit-base-x="0" data-hf-edit-base-y="0"`;
      const runs = [
        // A plain cut, then the kinds the inspector writes, each on its own.
        { frames: 8, style: "", drawn: undefined },
        {
          // A punch-in that still covers the frame.
          frames: 12,
          attributes: position(60, 40),
          style: ";scale:1.25",
          drawn: placedAt(60, 40, 1.25, 0),
        },
        {
          // Smaller, turned and moved, over the page colour.
          frames: 12,
          attributes: position(20, 15),
          style: ";scale:0.7;rotate:8deg",
          drawn: placedAt(20, 15, 0.7, 8),
        },
        {
          // Cropped on three sides and faded over the page colour.
          frames: 12,
          style: ";clip-path:inset(0px 40px 30px 20px);opacity:0.6",
          drawn: undefined,
        },
        { frames: 8, still: "still.png", style: "", drawn: undefined },
        {
          // Squeezed to 4:3, so it is letterboxed over the page colour.
          frames: 8,
          still: "still.jpg",
          style: "",
          drawn: placedAt(0, 0, 1, 0, 0.75),
        },
        {
          frames: 8,
          still: "alpha.png",
          style: ";scale:0.8",
          drawn: placedAt(0, 0, 0.8, 0),
        },
      ] as const;
      let start = 0;
      const clips = runs.map((run, index) => {
        const timing = `data-start="${seconds(start)}" data-duration="${seconds(run.frames)}" data-track-index="0"`;
        const at = start;
        start += run.frames;
        return "still" in run
          ? `<img id="c${index}" class="clip" src="${run.still}" style="${box};object-fit:contain${run.style}" ${timing}>`
          : `<video id="c${index}" src="ntsc.mp4" muted style="${box};object-fit:contain${run.style}" ${timing} data-media-start="${seconds(at)}"${"attributes" in run ? run.attributes : ""}></video>`;
      });
      await writeFile(
        join(root, "index.html"),
        `<!doctype html>
<html lang="en"><head><meta charset="UTF-8">
<style>* { box-sizing: border-box; } html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; } body { background: #111111; } .stage { position: relative; width: 100%; height: 100%; overflow: hidden; }</style></head>
<body><main id="main" data-composition-id="main" data-no-timeline data-width="${WIDTH}" data-height="${HEIGHT}" data-duration="0" class="stage">
${clips.join("\n")}
<audio id="voice" src="ntsc.mp4" data-start="0" data-duration="${seconds(start)}" data-track-index="1"></audio>
<audio id="bed" src="bed.wav" data-start="0" data-duration="${seconds(start)}" data-track-index="2" data-volume="0.5"></audio>
</main></body></html>`,
      );
      const outputs = [];
      for (const [workers, renderer, encoder] of [
        [capture, "capture", undefined],
        [direct, "direct", "libx264"],
        [gpu, "direct", nvenc],
      ] as const) {
        const filename = `${renderer}-${outputs.length}.mp4`;
        const state = workers.start(
          {
            project: { id: "placed", dir: root },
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
        expect(state.encoder).toBe(encoder);
        outputs.push(state.outputPath);
      }
      const runOf = (frame: number) => {
        let end = 0;
        return runs.find((run) => (end += run.frames) > frame);
      };
      for (const output of outputs.slice(1))
        await expectParity(
          output,
          outputs[0]!,
          start,
          (frame) => runOf(frame)?.drawn,
        );
    } finally {
      await Promise.all([
        direct.cancelAll(),
        gpu.cancelAll(),
        capture.cancelAll(),
      ]);
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  300_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a clip of another shape exports from the source as frame capture draws it, with what lies beneath showing beside it",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-shapes-"));
    const scratchDir = `${root}-scratch`;
    const direct = createRenderWorkers({ scratchDir });
    const capture = createRenderWorkers({ scratchDir, directExport: false });
    try {
      await Promise.all([
        source(join(root, "wide.mp4"), "640x360", "30", BT709, true),
        source(join(root, "tall.mp4"), "360x640", "30", BT709),
      ]);
      const fps = { num: 30, den: 1 };
      const seconds = (frames: number) =>
        String(Math.round((frames / 30) * 1e6) / 1e6);
      const box = "position:absolute;inset:0;width:100%;height:100%";
      const position = (x: number, y: number) =>
        ` data-x="${x}" data-y="${y}" data-hf-edit-base-x="0" data-hf-edit-base-y="0"`;
      const dissolve = transitionAttributes(
        "in",
        { kind: "dissolve", duration: 6, alignment: "center" },
        false,
        fps,
      )
        .map(([name, value]) => (value === null ? "" : ` ${name}="${value}"`))
        .join("");
      const grade = ` data-color-grading="${JSON.stringify({ adjust: { exposure: 0.2, contrast: 0.1 } }).replaceAll('"', "&quot;")}"`;
      // The tall clip as Cutroom places it, then as the inspector and Fit change it.
      const runs: { style: string; extra?: string; alone?: boolean }[] = [
        { style: ";object-fit:contain" },
        { style: ";object-fit:contain", extra: dissolve },
        { style: ";object-fit:contain", extra: grade },
        { style: ";object-fit:cover" },
        { style: ";object-fit:fill" },
        // Filling the frame by its scale, and moved.
        { style: ";object-fit:contain;scale:3.1605", extra: position(0, 90) },
        {
          style: ";object-fit:contain;scale:0.7;rotate:8deg",
          extra: position(60, 15),
          alone: true,
        },
        { style: ";object-fit:contain;clip-path:inset(30px 240px 20px 250px)" },
        { style: ";object-fit:contain;opacity:0.6", alone: true },
      ];
      const length = 10;
      const end = runs.length * length;
      const clips = runs.flatMap(({ style, extra = "", alone }, index) => {
        const timing = (at: number) =>
          `muted data-start="${seconds(index * length)}" data-duration="${seconds(length)}" data-media-start="${seconds(at)}"`;
        return [
          ...(alone
            ? []
            : [
                `<video id="w${index}" src="wide.mp4" ${timing(index * length)} data-track-index="0" style="${box};object-fit:contain"></video>`,
              ]),
          `<video id="t${index}" src="tall.mp4" ${timing(40 + index * length)} data-track-index="1" style="${box}${style}"${extra}></video>`,
        ];
      });
      await writeFile(
        join(root, "index.html"),
        `<!doctype html>
<html lang="en"><head><meta charset="UTF-8">
<style>* { box-sizing: border-box; } html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; } body { background: #111111; } .stage { position: relative; width: 100%; height: 100%; overflow: hidden; }</style>${transitionStyle()}</head>
<body><main id="main" data-composition-id="main" data-no-timeline data-width="${WIDTH}" data-height="${HEIGHT}" data-duration="0" class="stage">
${clips.join("\n")}
<audio id="voice" src="wide.mp4" data-start="0" data-duration="${seconds(end)}" data-track-index="2"></audio>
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
            project: { id: "shapes", dir: root },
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
        expect(state.captureNotes).toBeUndefined();
        expect(state.renderer).toBe(renderer);
        outputs.push(state.outputPath);
      }
      // The first clip's number reads across its 202 pixel width, in the middle of the frame.
      await expectParity(outputs[1]!, outputs[0]!, end, (frame) =>
        frame < length ? (x) => [219 + (x * 202) / WIDTH, 5] : () => [0, 0],
      );
      // Its sides land on the same whole pixels, with the wide clip right up to them.
      const [a, b] = await Promise.all(outputs.map(decode));
      for (const column of [218, 219, 420, 421]) {
        let difference = 0;
        for (let row = 0; row < HEIGHT; row++)
          for (let channel = 0; channel < 3; channel++) {
            const at = (row * WIDTH + column) * 3 + channel;
            difference += Math.abs(a![at]! - b![at]!);
          }
        expect(
          difference / (HEIGHT * 3),
          `column ${column} difference`,
        ).toBeLessThan(20);
      }
    } finally {
      await Promise.all([direct.cancelAll(), capture.cancelAll()]);
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  300_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a phone clip stored on its side exports from the source, turned as frame capture draws it",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-phone-"));
    const scratchDir = `${root}-scratch`;
    const direct = createRenderWorkers({ scratchDir });
    const capture = createRenderWorkers({ scratchDir, directExport: false });
    // Each file stores the picture turned one way and asks the player to turn it back.
    const phone = async (
      name: string,
      size: string,
      stored: string,
      turn: number,
    ) => {
      const upright = join(root, `upright-${name}`);
      const sideways = join(root, `stored-${name}`);
      await source(upright, size, "30", BT709, true);
      await command([
        ...["ffmpeg", "-v", "error", "-i", upright, "-vf", stored],
        ...["-c:v", "libx264", "-preset", "veryfast", "-crf", "12"],
        ...["-g", "15", "-c:a", "copy", sideways],
      ]);
      await command([
        ...["ffmpeg", "-v", "error", "-display_rotation", String(turn)],
        ...["-i", sideways, "-c", "copy", join(root, name)],
      ]);
    };
    try {
      await Promise.all([
        phone("left.mp4", "360x640", "transpose=cclock", -90),
        phone("right.mp4", "360x640", "transpose=clock", 90),
        phone("over.mp4", "640x360", "hflip,vflip", 180),
        command([
          "ffmpeg",
          ...["-v", "error", "-f", "lavfi", "-i"],
          "aevalsrc=0.2*sin(2*PI*(150*t+40*t*t)):s=48000:c=stereo:d=2",
          join(root, "bed.wav"),
        ]),
      ]);
      const fps = { num: 30, den: 1 };
      const length = 10;
      const clips = ["left.mp4", "right.mp4", "over.mp4"];
      const end = clips.length * length;
      await writeFile(
        join(root, "index.html"),
        project(
          fps,
          clips.map((src, index) => ({
            src,
            start: index * length,
            frames: length,
            mediaStart: 1 + index,
          })),
        ),
      );
      const outputs = [];
      for (const [workers, renderer] of [
        [capture, "capture"],
        [direct, "direct"],
      ] as const) {
        const filename = `${renderer}.mp4`;
        const state = workers.start(
          {
            project: { id: "phone", dir: root },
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
        expect(state.captureNotes).toBeUndefined();
        expect(state.renderer).toBe(renderer);
        outputs.push(state.outputPath);
      }
      // An upright phone clip is 202 pixels wide in the middle of the frame.
      const upright: Drawn = (x) => [219 + (x * 202) / WIDTH, 5];
      await expectParity(outputs[1]!, outputs[0]!, end, (frame) =>
        frame < 2 * length ? upright : undefined,
      );
      const last = (await decode(outputs[1]!)).subarray(
        (end - 1) * WIDTH * HEIGHT * 3,
      );
      expect(frameNumber(last)).toBe(3 * 30 + length - 1);
    } finally {
      await Promise.all([direct.cancelAll(), capture.cancelAll()]);
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  300_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "direct adjustment grades match capture after downscaling and placement",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-adjustment-"));
    const scratchDir = `${root}-scratch`;
    const direct = createRenderWorkers({ scratchDir });
    const browserPath =
      process.platform === "linux" ? browserExecutable() : undefined;
    const workerPath = browserPath
      ? join(scratchDir, "capture-worker.mjs")
      : undefined;
    const launchLog = join(scratchDir, "browser-args");
    const capture = createRenderWorkers({
      scratchDir,
      directExport: false,
      workerPath,
    });
    const fps = { num: 30, den: 1 };
    const range = { start: 12, end: 18 };
    try {
      if (browserPath && workerPath) {
        await mkdir(scratchDir, { recursive: true });
        const launcher = join(scratchDir, "record-chromium");
        await writeFile(
          launcher,
          `#!/bin/sh
printf '%s\\n' "$@" >> "$CUTROOM_TEST_LAUNCH_LOG"
exec "$CUTROOM_TEST_CHROMIUM" "$@"
`,
          { mode: 0o700 },
        );
        // Record the real browser's first launch flags, before capability fallback can hide them.
        await writeFile(
          workerPath,
          `process.env.CUTROOM_TEST_LAUNCH_LOG = ${JSON.stringify(launchLog)};
process.env.CUTROOM_TEST_CHROMIUM = ${JSON.stringify(browserPath)};
process.env.HYPERFRAMES_CHROME_ENV_PASSTHROUGH = "CUTROOM_TEST_LAUNCH_LOG,CUTROOM_TEST_CHROMIUM";
process.env.HYPERFRAMES_BROWSER_PATH = ${JSON.stringify(launcher)};
process.env.PRODUCER_HEADLESS_SHELL_PATH = ${JSON.stringify(launcher)};
process.env.PRODUCER_LOW_MEMORY_MODE = "false";
await import(${JSON.stringify(new URL("../src/server/hyperframes/renderWorker.ts", import.meta.url).href)});`,
        );
      }
      // Each pair of source columns averages to a gradient. A nonlinear LUT applied
      // before that average produces a different picture from grading after resize.
      const luma = "95+75*X/W+12*Y/H+if(mod(X,2),22,-22)";
      const gradient = `geq=r='${luma}':g='${luma}':b='${luma}'`;
      await command([
        "ffmpeg",
        "-v",
        "error",
        "-nostdin",
        "-f",
        "lavfi",
        "-i",
        `nullsrc=s=${WIDTH * 2}x${HEIGHT * 2}:r=30`,
        "-vf",
        `format=gbrp,${gradient},${BT709},loop=loop=29:size=1:start=0,setpts=N/(30*TB)`,
        "-t",
        "1",
        "-threads",
        "2",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "12",
        join(root, "plate.mp4"),
      ]);
      const fill =
        "position:absolute;inset:0;width:100%;height:100%;object-fit:cover";
      const html = `<!doctype html><html><head><style>html,body{margin:0;width:100%;height:100%;background:#30a060}main{position:relative;width:100%;height:100%}</style></head><body><main data-composition-id="main" data-width="${WIDTH}" data-height="${HEIGHT}" data-duration="1" data-fps="30">
  <video id="plain" muted src="plate.mp4" data-start="0" data-duration="0.5" data-track-index="0" style="${fill}"></video>
  <video id="placed" muted src="plate.mp4" data-start="0.5" data-duration="0.5" data-track-index="0" style="${fill};scale:0.8;opacity:0.6" data-color-grading='{"adjust":{"temperature":0.15}}'></video>
  <div id="lift" class="clip" data-start="0.2" data-duration="0.6" data-track-index="1" data-cutroom-adjustment data-color-grading='{"adjust":{"exposure":0.45}}'></div>
  <div id="look" class="clip" data-start="0.2" data-duration="0.6" data-track-index="2" data-cutroom-adjustment data-color-grading='{"curves":{"master":[[0,0],[0.32,0.24],[0.58,0.64],[0.78,0.88],[1,1]]}}'></div>
</main></body></html>`;
      const plan = planDirectExport(html, fps, range);
      if ("reason" in plan) throw new Error(plan.reason);
      expect(
        plan.segments.map(({ start, end, ...segment }) => [
          start,
          end,
          segment.kind === "source" && Boolean(segment.placement),
        ]),
      ).toEqual([
        [12, 15, false],
        [15, 18, true],
      ]);
      await writeFile(join(root, "index.html"), html);
      const outputs: string[] = [];
      for (const [name, workers] of [
        ["direct", direct],
        ["capture", capture],
      ] as const) {
        const filename = name + ".mp4";
        const state = workers.start(
          {
            project: { id: name, dir: root },
            outputPath: join(root, filename),
            format: "mp4",
            fps,
            quality: "high",
            jobId: name,
          },
          { filename, directory: root, range },
        );
        const deadline = Date.now() + 20_000;
        while (state.status === "rendering" && Date.now() < deadline)
          await Bun.sleep(50);
        expect(state.error).toBeUndefined();
        expect(state.renderer).toBe(name);
        outputs.push(state.outputPath);
      }
      if (workerPath) {
        const args = (await readFile(launchLog, "utf8")).split("\n");
        expect(args).toContain("--mute-audio");
        expect(args).not.toContain("--enable-begin-frame-control");
        expect(args).not.toContain("--deterministic-mode");
      }
      const [fast, browser] = await Promise.all(outputs.map(decode));

      const frameSize = WIDTH * HEIGHT * 3;
      const frames = range.end - range.start;
      expect(fast!.length).toBe(frames * frameSize);
      expect(browser!.length).toBe(frames * frameSize);
      for (let frame = 0; frame < frames; frame++) {
        const errors = new Uint32Array(256);
        let total = 0;
        const offset = frame * frameSize;
        for (let i = offset; i < offset + frameSize; i++) {
          const error = Math.abs(fast![i]! - browser![i]!);
          errors[error]!++;
          total += error;
        }
        let remaining = Math.ceil(frameSize * 0.99);
        const p99 = errors.findIndex((count) => (remaining -= count) <= 0);
        expect(
          total / frameSize,
          `frame ${frame + range.start} mean`,
        ).toBeLessThanOrEqual(1.5);
        expect(p99, `frame ${frame + range.start} p99`).toBeLessThanOrEqual(10);
      }
    } finally {
      await Promise.all([direct.cancelAll(), capture.cancelAll()]);
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  45_000,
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

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a mixed export reports audio work and encodes against the full output length",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-mixed-progress-"));
    const scratchDir = root + "-scratch";
    const workers = createRenderWorkers({ scratchDir });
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
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "marked and mixed exports keep off-range elements in the page",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-dom-"));
    const scratchDir = root + "-scratch";
    const capture = createRenderWorkers({ scratchDir, directExport: false });
    const direct = createRenderWorkers({ scratchDir });
    const fps = { num: 30, den: 1 };
    const section = { start: 60, end: 90 };
    const page = (clip: string, css: string, script = "") =>
      `<!doctype html><html><head><style>
      html,body{margin:0;width:100%;height:100%;overflow:hidden}
      .stage{position:relative;width:100%;height:100%;overflow:hidden}
      #title{position:absolute;inset:0;background:#00f}
      ${css}
      </style></head><body><main id="main" class="stage" data-composition-id="main" data-no-timeline data-width="640" data-height="360" data-duration="3">
      ${clip}
      <div id="title" class="clip" data-start="2" data-duration="1" data-track-index="1"></div>
      ${script}</main></body></html>`;
    const video =
      '<video id="v1" muted src="shot.mp4" data-start="0" data-duration="1" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain"></video>';
    let output = 0;
    try {
      await source(join(root, "shot.mp4"), "640x360", "30", BT709);
      const render = async (
        html: string,
        renderer: "mixed" | "capture",
        range: typeof section | null,
        format: "mp4" | "mov" = "mp4",
      ) => {
        await writeFile(join(root, "index.html"), html);
        const filename = `output-${++output}.${format}`;
        const workers = renderer === "mixed" ? direct : capture;
        const state = workers.start(
          {
            project: { id: "export-dom", dir: root },
            outputPath: join(root, filename),
            format,
            fps,
            quality: "draft",
            jobId: filename,
          },
          { filename, directory: root, range },
        );
        const deadline = Date.now() + 45_000;
        while (state.status === "rendering" && Date.now() < deadline)
          await Bun.sleep(50);
        expect(state.error).toBeUndefined();
        expect(state.status).toBe("complete");
        expect(state.renderer).toBe(renderer);
        const bytes = await command([
          "ffmpeg",
          "-v",
          "error",
          "-i",
          state.outputPath,
          "-vf",
          "format=rgba,crop=1:1:320:180",
          "-pix_fmt",
          "rgba",
          "-f",
          "rawvideo",
          "pipe:1",
        ]);
        expect(bytes.length / 4).toBe(range ? 30 : 90);
        return Array.from({ length: 30 }, (_, index) => {
          const offset = (bytes.length / 4 - 30 + index) * 4;
          const [red, green, blue, alpha] = bytes.subarray(offset, offset + 4);
          return red! > 240 && green! < 16 && blue! < 16 && alpha === 255;
        });
      };
      const expected = Array.from({ length: 30 }, () => true);
      const nextVideo = video
        .replace('id="v1"', 'id="v2"')
        .replace('data-start="0"', 'data-start="1"');
      for (const [name, html, renderer, range, format, detaches] of [
        [
          "marked CSS",
          page(video, "#title:nth-child(n+2){background:#f00}"),
          "capture",
          section,
          "mp4",
          true,
        ],
        [
          "marked script",
          page(
            video,
            "",
            '<script>if (document.getElementById("v1").getAttribute("src") === "shot.mp4") document.getElementById("title").style.background = "#f00";</script>',
          ),
          "capture",
          section,
          "mp4",
          false,
        ],
        [
          "mixed CSS",
          page(video + nextVideo, "#v1 ~ #title{background:#f00}"),
          "mixed",
          null,
          "mp4",
          true,
        ],
        [
          "marked ProRes",
          page(video, "#title:nth-child(n+2){background:#f00}"),
          "capture",
          section,
          "mov",
          true,
        ],
      ] as const) {
        expect(
          captureDocument(html, [section], fps).includes(
            'id="v1" muted data-cutroom-idle-src',
          ),
          name,
        ).toBe(detaches);
        const whole = await render(html, "capture", null, format);
        expect(whole, name).toEqual(expected);
        expect(await render(html, renderer, range, format), name).toEqual(
          whole,
        );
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
  "a hard zoom punches in and out on the same frames in capture and the direct export",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-hard-zoom-"));
    const scratchDir = `${root}-scratch`;
    const direct = createRenderWorkers({ scratchDir });
    const capture = createRenderWorkers({ scratchDir, directExport: false });
    // Twice the size from the top of the frame, so half the frame number stays in frame.
    const box = { x: 0.25, y: 0, width: 0.5, height: 0.5 };
    const zoom = { start: 10, end: 20 };
    try {
      await Promise.all([
        source(join(root, "a.mp4"), "640x360", "30000/1001", BT709, true),
        command([
          "ffmpeg",
          ...["-v", "error", "-f", "lavfi", "-i"],
          "aevalsrc=0.2*sin(2*PI*(150*t+40*t*t)):s=48000:c=stereo:d=2",
          join(root, "bed.wav"),
        ]),
      ]);
      for (const fps of [
        { num: 30000, den: 1001 },
        { num: 24000, den: 1001 },
        { num: 30, den: 1 },
      ]) {
        const frames = 30;
        const base = parseComposition(
          project(fps, [
            { src: "a.mp4", start: 0, frames, mediaStart: 0 },
          ]).replace(
            'data-duration="0"',
            `data-duration="0" data-fps="${fps.num}/${fps.den}"`,
          ),
          emptyTimelineSettings(),
        );
        const origins = new Map<string, ClipOrigin>();
        const timeline = applyAll(
          base.timeline,
          CommandSchema.array().parse([
            {
              type: "insert",
              track: 3,
              at: zoom.start,
              clip: {
                kind: "adjustment",
                duration: zoom.end - zoom.start,
                region: { effect: "zoom", box, in: 0, out: 0 },
              },
            },
          ]),
          {
            mediaLengths: new Map([
              ["a.mp4", 5],
              ["bed.wav", 2],
            ]),
            onCreate: (id, origin) => origins.set(id, origin),
          },
        );
        await writeFile(
          join(root, "index.html"),
          patchComposition(base, timeline, origins),
        );
        const outputs = [];
        for (const [workers, name] of [
          [capture, "capture"],
          [direct, "direct"],
        ] as const) {
          const filename = `${name}-${fps.num}.mp4`;
          const state = workers.start(
            {
              project: { id: "hard-zoom", dir: root },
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
          // The frames around the zoom draw from the source.
          if (name === "direct") expect(state.renderer).not.toBe("capture");
          outputs.push(state.outputPath);
        }
        await expectParity(outputs[1]!, outputs[0]!, frames, (frame) =>
          frame >= zoom.start && frame < zoom.end
            ? (x, y) => [
                (x - box.x * WIDTH) / box.width,
                (y - box.y * HEIGHT) / box.width,
              ]
            : undefined,
        );
      }
    } finally {
      await Promise.all([direct.cancelAll(), capture.cancelAll()]);
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  // Six exports, three of them capturing 30 frames in Chromium.
  180_000,
);
