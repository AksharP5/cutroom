import { expect, test } from "bun:test";
import {
  encodeFramesFromDir,
  getEncoderPreset,
  spawnStreamingEncoder,
} from "@hyperframes/engine";
import { randomBytes } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createRenderWorkers } from "../src/server/hyperframes/jobs";
import type { Region } from "../src/shared/timeline/region";
import { regionDraftRule } from "../src/shared/timeline/regionStyle";
import {
  command,
  project,
  render,
  webmColor,
  probe,
  frames,
  overBlue,
  near,
  ready,
} from "./export-formats-fixture";
import { pngWith } from "./export-fixture";

test.skipIf(!Bun.which("ffmpeg"))(
  "WebM file and streaming encoders convert SDR frames to BT.709 and preserve alpha",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "webm-encoder-color-"));
    const width = 32;
    const height = 32;
    const options = {
      ...getEncoderPreset("standard", "webm"),
      fps: { num: 30, den: 1 },
      width,
      height,
    };
    async function checkColor(path: string, alpha: number) {
      expect((await probe(path))[0], path).toMatchObject(webmColor);
      const decoded = await frames(path, width, height);
      expect(decoded).toHaveLength(1);
      const rgba = decoded[0]!.at(16, 16);
      expect(near(rgba, [200, 60, 40, alpha], 3), JSON.stringify(rgba)).toBe(
        true,
      );
    }

    const framesToEncode = [
      { extension: "png", pixelFormat: "rgba", imageFormat: "png", alpha: 128 },
      {
        extension: "jpg",
        pixelFormat: "yuvj420p",
        imageFormat: "jpeg",
        alpha: 255,
      },
      {
        extension: "raw",
        pixelFormat: "rgb48le",
        imageFormat: undefined,
        alpha: 255,
      },
    ] as const;
    try {
      for (const {
        extension,
        pixelFormat,
        imageFormat,
        alpha,
      } of framesToEncode) {
        const directory = join(root, extension);
        await mkdir(directory);
        const input = join(directory, `0000.${extension}`);
        await command([
          "ffmpeg",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          `color=c=0xc83c28@0.5:s=${width}x${height},format=${pixelFormat}`,
          "-frames:v",
          "1",
          ...(imageFormat ? [] : ["-f", "rawvideo"]),
          input,
        ]);

        if (imageFormat) {
          const outputPath = join(root, `files-${extension}.webm`);
          const result = await encodeFramesFromDir(
            directory,
            `%04d.${extension}`,
            outputPath,
            options,
          );
          expect(result.success, result.error).toBe(true);
          await checkColor(outputPath, alpha);
        }
        const outputPath = join(root, `stream-${extension}.webm`);
        const stream = await spawnStreamingEncoder(outputPath, {
          ...options,
          ...(pixelFormat === "rgb48le"
            ? { rawInputFormat: pixelFormat }
            : { imageFormat }),
        });
        await stream.writeFrame(
          Buffer.from(await Bun.file(input).arrayBuffer()),
        );
        const result = await stream.close();
        expect(result.success, result.error).toBe(true);
        await checkColor(outputPath, alpha);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!ready)(
  "MOV, WebM and GIF keep full chroma when extracting SDR footage for browser capture",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-chroma-formats-"));
    try {
      await command([
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=s=96x64:r=30:d=0.2",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        join(root, "source.mp4"),
      ]);
      await writeFile(
        join(root, "index.html"),
        `<!doctype html><style>body{margin:0}</style>
<main data-composition-id="main" data-width="96" data-height="64" data-duration="0.2">
  <video id="picture" class="clip" src="source.mp4" muted data-start="0" data-duration="0.2" data-track-index="0"
    style="position:absolute;inset:0;width:100%;height:100%"></video>
</main>`,
      );
      for (const format of ["mov", "webm", "gif"] as const) {
        // Give each export a cold cache so it has to extract its own frame.
        const frameCache = join(`${root}-scratch`, format + "-frames");
        await render(root, format, { format, frameCache });
        const frame = (await readdir(frameCache, { recursive: true })).find(
          (name) => name.endsWith("frame_00001.jpg"),
        );
        if (!frame) throw new Error(`${format} did not extract a JPEG.`);
        expect((await probe(join(frameCache, frame)))[0], format).toMatchObject(
          {
            codec_name: "mjpeg",
            pix_fmt: "yuvj444p",
          },
        );
      }
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(`${root}-scratch`, { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(!ready)(
  "MOV and WebM exports key over a colour, whole or marked, with their codecs and sound",
  async () => {
    const root = await project();
    try {
      for (const format of ["mov", "webm"] as const)
        for (const range of [null, { start: 10, end: 40 }]) {
          const path = await render(
            root,
            `${format}-${range ? "marked" : "whole"}`,
            { format, range },
          );
          const streams = await probe(path);
          const video = streams.find((s) => s.codec_type === "video");
          const audio = streams.find((s) => s.codec_type === "audio");
          if (format === "mov") {
            expect(video?.codec_name).toBe("prores");
            expect(video?.profile).toBe("4444");
            expect(video?.pix_fmt).toStartWith("yuva444p");
            expect(audio?.codec_name).toBe("aac");
          } else {
            expect(video).toMatchObject({ codec_name: "vp9", ...webmColor });
            expect(video?.tags?.ALPHA_MODE).toBe("1");
            expect(audio?.codec_name).toBe("opus");
          }
          const decoded = await frames(path);
          expect(decoded.length).toBe(range ? 30 : 60);
          const first = range?.start ?? 0;
          const before = decoded[12 - first]!; // 0.4 s
          const after = decoded[30 - first]!; // 1.0 s
          // The page's own background is cleared, so empty areas are transparent.
          expect(after.at(10, 170)[3]).toBe(0);
          expect(overBlue(after.at(10, 170))).toEqual([0, 0, 255]);
          expect(before.at(50, 50)[3]).toBe(0);
          expect(
            near(overBlue(after.at(50, 50)), [255, 128, 0], 4),
            String(after.at(50, 50)),
          ).toBe(true);
          // Partial transparency survives: half green over blue.
          expect(Math.abs(after.at(130, 50)[3] - 128)).toBeLessThanOrEqual(3);
          expect(
            near(overBlue(after.at(130, 50)), [0, 128, 127], 6),
            String(after.at(130, 50)),
          ).toBe(true);
        }
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(`${root}-scratch`, { recursive: true, force: true });
    }
  },
  300_000,
);

test.skipIf(!ready)(
  "a transparent GIF keeps the colours of a title that appears and stays, whole or marked",
  async () => {
    const root = await project();
    try {
      for (const range of [null, { start: 10, end: 40 }]) {
        const path = await render(root, `gif-${range ? "marked" : "whole"}`, {
          format: "gif",
          range,
          gifTransparent: true,
        });
        expect((await probe(path))[0]?.codec_name).toBe("gif");
        const decoded = await frames(path);
        expect(decoded.length).toBe(range ? 30 : 60);
        const last = decoded.at(-1)!;
        // HyperFrames' own GIF palette leaves these out and draws the box black.
        expect(near(last.at(50, 50), [255, 128, 0, 255], 12)).toBe(true);
        expect(last.at(10, 170)[3]).toBe(0);
        expect(decoded[0]!.at(50, 50)[3]).toBe(0);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(`${root}-scratch`, { recursive: true, force: true });
    }
  },
  300_000,
);

test.skipIf(!ready)(
  "a GIF shows the page's background, and see-through boxes over it, whole or marked",
  async () => {
    const root = await project();
    try {
      for (const range of [null, { start: 10, end: 40 }]) {
        const path = await render(root, `gif-${range ? "marked" : "whole"}`, {
          format: "gif",
          range,
        });
        const decoded = await frames(path);
        expect(decoded.length).toBe(range ? 30 : 60);
        for (const [x, y, colour] of [
          [10, 170, [17, 17, 17, 255]],
          [50, 50, [255, 128, 0, 255]],
          [130, 50, [8, 136, 8, 255]],
        ] as const) {
          const pixel = decoded.at(-1)!.at(x, y);
          expect(near(pixel, [...colour], 12), String(pixel)).toBe(true);
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(`${root}-scratch`, { recursive: true, force: true });
    }
  },
  300_000,
);

test.skipIf(!ready)(
  "a blur hides a see-through picture, in a MOV, a graded layer and a masked scene",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-blur-"));
    const size = { width: 320, height: 180 };
    const region: Region = {
      effect: "blur",
      box: { x: 0, y: 0, width: 1, height: 0.5 },
      in: 0,
      out: 0,
      ease: "linear",
      blur: 20,
      dim: 0,
      area: "inside",
      radius: 0,
      feather: 0,
    };
    const blurred = `<div class="clip" data-start="0" data-duration="0.2" data-track-index="0" style="position:absolute;inset:0;opacity:0.5;background:repeating-linear-gradient(90deg,#000 0 10px,#fff 10px 20px)"></div>
<div id="blur" class="clip" data-cutroom-adjustment data-start="0" data-duration="0.2" data-track-index="1" style="position:absolute;inset:0"></div>
<style>${regionDraftRule("blur", region, size)}</style>`;
    const frame = `data-width="320" data-height="180" data-duration="0.2"`;
    const main = (inner: string) =>
      writeFile(
        join(root, "index.html"),
        `<!doctype html><html><head><style>body{margin:0;background:#000}</style></head><body><main data-composition-id="main" ${frame} data-fps="30" style="position:relative;width:320px;height:180px">${inner}</main></body></html>`,
      );
    try {
      await writeFile(
        join(root, "scene.html"),
        `<template><div data-composition-id="scene" data-no-timeline ${frame} style="position:relative;width:320px;height:180px">${blurred}</div></template>`,
      );
      for (const [name, format, inner] of [
        ["plain", "mov", blurred],
        [
          "graded",
          "mp4",
          blurred.replace(
            "data-cutroom-adjustment",
            `$& data-cutroom-region data-color-grading='{"adjust":{"saturation":-0.6}}'`,
          ),
        ],
        [
          "masked",
          "mp4",
          `<div class="clip" data-composition-id="scene" data-composition-src="scene.html" ${frame} data-start="0" data-track-index="0" style="position:absolute;inset:0;mask:linear-gradient(#000,#000)"></div>`,
        ],
      ] as const) {
        await main(inner);
        const decoded = (
          await frames(await render(root, name, { format }))
        )[2]!;
        const spread = (y: number) => {
          const row = Array.from({ length: 100 }, (_, x) => {
            const [r, , , alpha] = decoded.at(110 + x, y);
            return (r * alpha) / 255;
          });
          return Math.max(...row) - Math.min(...row);
        };
        expect(spread(135), name + " beside the blur").toBeGreaterThan(100);
        expect(spread(45), name + " under the blur").toBeLessThan(6);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(`${root}-scratch`, { recursive: true, force: true });
    }
  },
  120_000,
);

test.skipIf(!ready)(
  "a graded still has its grade from its first frame, however long it takes to load",
  async () => {
    const root = await project();
    try {
      const red = join(root, "red.png");
      await command([
        ...["ffmpeg", "-v", "error", "-f", "lavfi", "-i"],
        ...["color=red:s=320x180,format=rgb24", "-frames:v", "1", red],
      ]);
      await writeFile(
        red,
        pngWith(await readFile(red), "paDd", randomBytes(80_000_000)),
      );
      await writeFile(
        join(root, "index.html"),
        `<!doctype html><html><head><style>body{margin:0}</style></head><body><main data-composition-id="main" data-width="320" data-height="180" data-duration="0.3" data-fps="30" style="position:relative;width:320px;height:180px"><img id="still" class="clip" src="red.png" data-start="0.1" data-duration="0.2" data-track-index="0" data-color-grading='{"adjust":{"saturation":-1}}' style="position:absolute;inset:0;width:100%;height:100%"></main></body></html>`,
      );
      const decoded = await frames(
        await render(root, "graded", { format: "mov" }),
      );
      for (const frame of [3, 8]) {
        const [r, g, b] = decoded[frame]!.at(160, 90);
        expect(
          Math.abs(r - g) + Math.abs(g - b),
          `frame ${frame}`,
        ).toBeLessThan(12);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(`${root}-scratch`, { recursive: true, force: true });
    }
  },
  120_000,
);

test.skipIf(!ready)(
  "a 24 fps export of a 30 fps composition shows each moment at its own time",
  async () => {
    const root = await project();
    const fps = { num: 24, den: 1 };
    try {
      // The box appears at 0.5 s: frame 12 at 24 fps. Frames 8 to 32 are 10 to 40 at 30 fps.
      for (const [range, count, appears] of [
        [null, 48, 12],
        [{ start: 8, end: 32 }, 24, 4],
      ] as const) {
        const path = await render(root, `rate-${range ? "marked" : "whole"}`, {
          format: "mov",
          fps,
          range,
        });
        const decoded = await frames(path);
        expect(decoded.length).toBe(count);
        expect(decoded[appears - 1]!.at(50, 50)[3]).toBe(0);
        expect(decoded[appears]!.at(50, 50)[3]).toBe(255);
        const stream = z
          .object({ streams: z.array(z.object({ r_frame_rate: z.string() })) })
          .parse(
            JSON.parse(
              String(
                await command([
                  "ffprobe",
                  ...["-v", "error", "-select_streams", "v:0"],
                  ...["-show_entries", "stream=r_frame_rate", "-of", "json"],
                  path,
                ]),
              ),
            ),
          ).streams[0];
        expect(stream?.r_frame_rate).toBe("24/1");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(`${root}-scratch`, { recursive: true, force: true });
    }
  },
  300_000,
);

test.skipIf(!ready)(
  "a 1080p export of a smaller composition draws the page at 1080p instead of stretching it",
  async () => {
    const root = await project();
    try {
      const path = await render(root, "supersampled", {
        format: "mp4",
        range: { start: 0, end: 3 },
        outputResolution: "landscape",
      });
      const video = (await probe(path)).find((s) => s.codec_type === "video");
      expect([video?.width, video?.height]).toEqual([1920, 1080]);
      // The circle's edge: drawn at 1080p it is about a pixel wide; stretched six times from
      // 320 x 180 it would be about six. Count the pixels between black and white.
      const { frame } = (await frames(path, 1920, 1080))[0]!;
      let edge = 0;
      for (let y = 240; y < 840; y++)
        for (let x = 1200; x < 1800; x++) {
          const luma = frame[(y * 1920 + x) * 4]!;
          if (luma > 40 && luma < 215) edge++;
        }
      const circumference = 2 * Math.PI * 300;
      expect(edge).toBeLessThan(circumference * 2);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(`${root}-scratch`, { recursive: true, force: true });
    }
  },
  300_000,
);

test.skipIf(!ready)(
  "cancelling a MOV while it captures, or a GIF while it encodes, leaves no file behind",
  async () => {
    const root = await project();
    const workers = createRenderWorkers({ scratchDir: `${root}-scratch` });
    try {
      for (const [format, when] of [
        ["mov", (stage?: string, code?: string) => code === "capture"],
        // At 1080p the GIF's own encode takes long enough to stop it there.
        ["gif", (stage?: string) => stage === "Encoding GIF"],
      ] as const) {
        const filename = `cancelled.${format}`;
        const state = workers.start(
          {
            project: { id: "formats", dir: root },
            outputPath: join(root, filename),
            format,
            fps: { num: 30, den: 1 },
            quality: "standard",
            jobId: filename,
            outputResolution: format === "gif" ? "landscape" : undefined,
          },
          { filename, directory: root, range: null },
        );
        while (
          state.status === "rendering" &&
          !when(state.stage, state.stageProgress?.code)
        )
          await Bun.sleep(5);
        expect(state.status).toBe("rendering");
        await state.cancel();
        expect(state.status).toBe("cancelled");
        expect(
          (await readdir(root)).filter((name) => name !== "tone.wav"),
        ).toEqual(["index.html"]);
        expect(await readdir(`${root}-scratch`)).toEqual([]);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(`${root}-scratch`, { recursive: true, force: true });
    }
  },
  300_000,
);
