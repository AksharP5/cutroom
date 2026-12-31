import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRenderWorkers } from "../src/server/hyperframes/jobs";
import { browserExecutable } from "../src/server/hyperframes/render";
import { decode, project, WIDTH } from "./export-fixture";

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

const colours = ["ff0000", "00ff00", "0000ff", "c08060"];
const hex = (colour: string) =>
  [0, 2, 4].map((at) => parseInt(colour.slice(at, at + 2), 16));
// What Chromium's colour-managed preview (the capture browser) draws for each source,
// sampled from its screenshots. Untagged H.264 under 720 lines is BT.601 there, gamut
// included; from 720 lines it is BT.709, so these BT.601-encoded bars shift. With a GPU,
// untagged opaque VP9 is BT.709 at every size.
const rows = [
  { name: "CSS", source: null, expected: colours.map(hex) },
  {
    name: "untagged SD",
    source: { size: "640x360", encode: "format=yuv420p" },
    expected: [
      [248, 36, 0],
      [63, 251, 0],
      [26, 34, 254],
      [187, 128, 93],
    ],
  },
  {
    name: "untagged HD",
    source: { size: "1280x720", encode: "format=yuv420p" },
    expected: [
      [255, 24, 0],
      [0, 214, 0],
      [0, 15, 255],
      [196, 131, 91],
    ],
  },
  {
    name: "untagged SD VP9",
    source: {
      size: "640x360",
      encode:
        "format=yuv420p,setparams=colorspace=unknown:color_primaries=unknown:color_trc=unknown:range=unknown",
      codec: ["-c:v", "libvpx-vp9", "-cpu-used", "8"],
      extension: "webm",
    },
    expected: [
      [255, 24, 0],
      [0, 214, 0],
      [0, 15, 255],
      [196, 131, 91],
    ],
  },
  {
    name: "tagged BT.709 HD",
    source: {
      size: "1280x720",
      encode:
        "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv",
    },
    expected: colours.map(hex),
  },
];
// 4:2:0 encoding twice, and Chromium's own rounding, move flat patches by up to 3.
const tolerance = 6;

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "exports draw CSS and video colours as the preview does, tagged BT.709",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-colour-"));
    // The project is the whole folder, so its scratch lives beside it.
    const scratchDir = `${root}-scratch`;
    const workers = createRenderWorkers({ scratchDir });
    try {
      const bars = colours.map((colour) => `color=c=0x${colour}:s=40x40`);
      const videos = await Promise.all(
        rows.map(async ({ source }, index) => {
          if (!source) return "";
          const file = `source-${index}.${source.extension ?? "mp4"}`;
          await command([
            "ffmpeg",
            ...["-v", "error", "-nostdin", "-f", "lavfi", "-i"],
            `${bars.map((bar, at) => `${bar}:d=1[c${at}]`).join(";")};${colours.map((_, at) => `[c${at}]`).join("")}hstack=inputs=${colours.length},scale=${source.size}:flags=neighbor,format=rgb24`,
            ...["-r", "30"],
            ...(source.codec ?? ["-c:v", "libx264", "-preset", "ultrafast"]),
            ...["-crf", "8", "-vf", source.encode, join(root, file)],
          ]);
          return `<video class="clip" src="${file}" muted data-start="0" data-duration="1" data-media-start="0" data-track-index="${index}" style="position:absolute;left:0;top:${index * 90}px;width:640px;height:90px;object-fit:fill"></video>`;
        }),
      );
      const css = colours
        .map(
          (colour, at) =>
            `<div style="position:absolute;left:${at * 160}px;top:0;width:160px;height:90px;background:#${colour}"></div>`,
        )
        .join("");
      await writeFile(
        join(root, "index.html"),
        `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;overflow:hidden}</style></head><body><main data-composition-id="main" data-width="640" data-height="${rows.length * 90}" data-fps="30/1" data-duration="1" style="position:relative;width:640px;height:${rows.length * 90}px">${css}${videos.join("")}</main></body></html>`,
      );
      const outputPath = join(root, "export.mp4");
      const state = workers.start(
        {
          project: { id: "colour", dir: root },
          outputPath,
          format: "mp4",
          fps: { num: 30, den: 1 },
          quality: "high",
          jobId: "colour",
        },
        { filename: "export.mp4", directory: root, range: null },
      );
      const deadline = Date.now() + 60_000;
      while (state.status === "rendering" && Date.now() < deadline)
        await Bun.sleep(50);
      expect(state.error).toBeUndefined();
      expect(state.status).toBe("complete");

      const tags = await command([
        "ffprobe",
        ...["-v", "error", "-select_streams", "v", "-of", "json"],
        "-show_entries",
        "stream=color_space,color_primaries,color_transfer,color_range",
        outputPath,
      ]);
      expect(JSON.parse(tags.toString()).streams[0]).toEqual({
        color_range: "tv",
        color_space: "bt709",
        color_transfer: "bt709",
        color_primaries: "bt709",
      });

      // Decoded as a player would, from the file's tags.
      const frame = await command([
        "ffmpeg",
        ...["-v", "error", "-i", outputPath, "-vf", "select=eq(n\\,15)"],
        ...["-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"],
      ]);
      const drawn = rows.map((_, row) =>
        colours.map((_, column) => {
          const sum = [0, 0, 0];
          for (let y = row * 90 + 41; y < row * 90 + 50; y++)
            for (let x = column * 160 + 76; x < column * 160 + 85; x++)
              for (let k = 0; k < 3; k++)
                sum[k]! += frame[(y * 640 + x) * 3 + k]!;
          return sum.map((total) => Math.round(total / 81));
        }),
      );
      for (const [row, { name, expected }] of rows.entries())
        for (const [column, colour] of expected.entries()) {
          const actual = drawn[row]![column]!;
          const error = Math.max(
            ...actual.map((value, k) => Math.abs(value - colour[k]!)),
          );
          expect(
            error,
            `${name} #${colours[column]} drew ${actual}, preview ${colour}`,
          ).toBeLessThanOrEqual(tolerance);
        }
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  // Encodes four sources, captures 30 Chromium frames, and decodes one.
  90_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "whole and marked MP4 capture preserve hard chroma edges",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-chroma-"));
    const project = join(root, "project");
    const workers = createRenderWorkers({
      scratchDir: join(root, "scratch"),
      directExport: false,
    });
    const width = 320;
    const height = 192;
    const rate = { num: 30, den: 1 };
    const bars = [
      [240, 15, 20],
      [22, 219, 35],
      [25, 31, 238],
      [215, 216, 32],
      [224, 218, 207],
      [20, 21, 25],
    ];
    try {
      await Bun.write(
        join(project, "index.html"),
        `<!doctype html>
        <html><head><style>body { margin: 0; }</style></head><body>
        <main data-composition-id="main" data-width="${width}" data-height="${height}" data-duration="0.4">
          <video id="picture" src="source.mp4" muted class="clip" data-start="0" data-duration="0.4" data-track-index="0"
            style="position:absolute;inset:0;width:100%;height:100%"></video>
        </main></body></html>`,
      );
      const rgb = Buffer.alloc(width * height * 3);
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) {
          const colour =
            bars[(Math.floor(x / 40) + Math.floor(y / 31)) % bars.length]!;
          rgb.set(colour, (y * width + x) * 3);
        }
      const ppm = join(root, "chart.ppm");
      await writeFile(
        ppm,
        Buffer.concat([Buffer.from(`P6\n${width} ${height}\n255\n`), rgb]),
      );
      const source = join(project, "source.mp4");
      await command([
        "ffmpeg",
        ...["-v", "error", "-loop", "1", "-framerate", "30", "-i", ppm],
        "-vf",
        "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv",
        ...[
          "-frames:v",
          "12",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-crf",
          "8",
        ],
        source,
      ]);
      const readFrame = (path: string) =>
        command([
          "ffmpeg",
          ...["-v", "error", "-i", path, "-frames:v", "1"],
          "-vf",
          "scale=flags=bicubic+accurate_rnd+full_chroma_int",
          ...["-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"],
        ]);
      const reference = await readFrame(source);
      for (const range of [null, { start: 1, end: 8 }]) {
        const jobId = range ? "marked" : "whole";
        const filename = jobId + ".mp4";
        const outputPath = join(root, filename);
        const state = workers.start(
          {
            project: { id: "chroma", dir: project },
            outputPath,
            format: "mp4",
            fps: rate,
            quality: "standard",
            jobId,
          },
          { filename, directory: root, range },
        );
        const deadline = Date.now() + 20_000;
        while (state.status === "rendering" && Date.now() < deadline)
          await Bun.sleep(25);
        expect(state.error).toBeUndefined();
        expect(state.status).toBe("complete");
        const frame = await readFrame(outputPath);
        expect(frame.length).toBe(reference.length);
        // Track the tail of the RGB errors so large, narrow colour fringes cannot
        // pass just because interior pixels match.
        let errors = 0;
        for (let i = 0; i < frame.length; i++)
          if (Math.abs(frame[i]! - reference[i]!) > 35) errors++;
        expect(errors / frame.length, jobId).toBeLessThan(0.001);
        // Newer FFmpeg and other players place the colour by this label.
        const label = await command([
          ...["ffprobe", "-v", "error", "-select_streams", "v:0"],
          ...["-show_entries", "stream=chroma_location", "-of", "csv=p=0"],
          outputPath,
        ]);
        expect(label.toString().trim(), jobId).toBe("left");
      }
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "MP4 export draws the video source assigned at initialization",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-scripted-source-"));
    const project = join(root, "project");
    const workers = createRenderWorkers({ scratchDir: join(root, "scratch") });
    const scripts = {
      authored: "",
      selector: 'document.getElementById("picture").src = "blue.mp4";',
      assignment:
        'for (const el of document.querySelectorAll("video")) el.src = "blue.mp4";',
      attribute:
        'document.querySelectorAll("video").forEach((el) => el.setAttribute("src", "blue.mp4"));',
    };
    try {
      await mkdir(project);
      for (const name of ["red", "blue"]) {
        await command([
          "ffmpeg",
          ...["-v", "error", "-f", "lavfi", "-i"],
          `color=${name}:s=320x180:r=30:d=1`,
          ...["-c:v", "libx264", "-pix_fmt", "yuv420p"],
          join(project, `${name}.mp4`),
        ]);
      }
      for (const [name, script] of Object.entries(scripts)) {
        await writeFile(
          join(project, "index.html"),
          `<!doctype html><html><head><style>html, body { margin:0;width:100%;height:100%;overflow:hidden }</style></head><body>
          <main data-composition-id="main" data-width="320" data-height="180" data-duration="1">
            <video id="picture" src="red.mp4" muted data-start="0" data-duration="1" data-track-index="0"
              style="position:absolute;inset:0;width:100%;height:100%"></video>
          </main>${script ? `<script>${script}</script>` : ""}</body></html>`,
        );
        const filename = `${name}.mp4`;
        const outputPath = join(root, filename);
        const state = workers.start(
          {
            project: { id: name, dir: project },
            outputPath,
            format: "mp4",
            fps: { num: 30, den: 1 },
            quality: "high",
            jobId: name,
          },
          { filename, directory: root, range: null, gpu: false },
        );
        const deadline = Date.now() + 20_000;
        while (state.status === "rendering" && Date.now() < deadline)
          await Bun.sleep(25);
        expect(state.error, name).toBeUndefined();
        expect(state.status, name).toBe("complete");
        expect(state.renderer, name).toBe(script ? "capture" : "direct");
        const rgb = await command([
          "ffmpeg",
          ...["-v", "error", "-i", outputPath],
          ...["-vf", "crop=4:4:158:88,format=rgb24"],
          ...["-f", "rawvideo", "pipe:1"],
        ]);
        const frameBytes = 4 * 4 * 3;
        const colour = script ? [24, 33, 252] : [248, 35, 0];
        expect(rgb.length / frameBytes, name).toBe(30);
        for (let frame = 0; frame < 30; frame++) {
          const at = frame * frameBytes;
          const pixel = [...rgb.subarray(at, at + 3)];
          const error = Math.max(
            ...colour.map((value, i) => Math.abs(value - pixel[i]!)),
          );
          expect(
            error,
            `${name} drew ${pixel} on frame ${frame}`,
          ).toBeLessThanOrEqual(tolerance);
        }
      }
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
    }
  },
  90_000,
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "greys export unchanged from full-range and BT.601 footage",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-greys-"));
    const workers = createRenderWorkers({ scratchDir: `${root}-scratch` });
    const greys = [0, 64, 128, 192, 255];
    const fps = { num: 30, den: 1 };
    try {
      for (const { name, size, range, format } of [
        { name: "webcam", size: "640x360", range: "pc", format: "yuvj420p" },
        { name: "recording", size: "1280x720", range: "tv", format: "yuv420p" },
      ]) {
        await command([
          "ffmpeg",
          ...["-v", "error", "-nostdin", "-f", "lavfi", "-i"],
          `${greys.map((grey, at) => `color=c=0x${grey.toString(16).padStart(2, "0").repeat(3)}:s=128x360:r=30:d=1,format=gbrp[g${at}]`).join(";")};${greys.map((_, at) => `[g${at}]`).join("")}hstack=inputs=${greys.length}`,
          ...["-f", "lavfi", "-i", "anullsrc=d=1"],
          "-vf",
          `scale=${size}:flags=neighbor,scale=out_color_matrix=bt601:out_range=${range}:flags=accurate_rnd+full_chroma_int,format=${format}`,
          ...["-c:v", "libx264", "-crf", "8", "-colorspace", "smpte170m"],
          join(root, `${name}.mp4`),
        ]);
        await writeFile(
          join(root, "index.html"),
          project(fps, [
            { src: `${name}.mp4`, start: 0, frames: 30, mediaStart: 0 },
          ]).replace(/^<audio id="bed".*$/m, ""),
        );
        const filename = `${name}-export.mp4`;
        const outputPath = join(root, filename);
        const state = workers.start(
          {
            project: { id: name, dir: root },
            outputPath,
            format: "mp4",
            fps,
            quality: "high",
            jobId: name,
          },
          { filename, directory: root, range: null },
        );
        const deadline = Date.now() + 30_000;
        while (state.status === "rendering" && Date.now() < deadline)
          await Bun.sleep(25);
        expect(state.error).toBeUndefined();
        expect(state.renderer).toBe("direct");
        const frame = await decode(outputPath);
        for (const [at, grey] of greys.entries()) {
          const pixel = (180 * WIDTH + at * 128 + 64) * 3;
          const drawn = [...frame.subarray(pixel, pixel + 3)];
          expect(
            Math.max(...drawn.map((value) => Math.abs(value - grey))),
            `${name} drew ${drawn} for ${grey}`,
          ).toBeLessThanOrEqual(2);
        }
      }
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
      await rm(`${root}-scratch`, { recursive: true, force: true });
    }
  },
  60_000,
);
