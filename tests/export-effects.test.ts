import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRenderWorkers } from "../src/server/hyperframes/jobs";
import { browserExecutable } from "../src/server/hyperframes/render";
import { probeNvenc } from "../src/server/hyperframes/nvenc";
import { planDirectExport } from "../src/server/hyperframes/directPlan";
import { prepareDirectExport } from "../src/server/hyperframes/directExport";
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
  command,
  BT709,
  source,
  decode,
  sound,
  project,
  expectParity,
} from "./export-fixture";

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
    const range = { start: 0, end: 104 };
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
            { src: "a.mp4", start: 0, frames: 62, mediaStart: 0 },
            { src: "b.mp4", start: 62, frames: 42, mediaStart: 1 },
          ],
          { titles: [{ start: 80, frames: 15 }] },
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
              in: 15,
              out: 6,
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
            at: 4,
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
            at: 36,
            clip: {
              kind: "adjustment",
              id: "blur",
              duration: 6,
              region: { effect: "blur", box, blur: 9 },
            },
          },
          {
            type: "insert",
            track: 3,
            at: 44,
            clip: {
              kind: "adjustment",
              id: "highlight",
              duration: 6,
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
          start: 36,
          end: 42,
          reason: 'Blur on "blur" reads underlying footage',
        },
        {
          kind: "capture",
          start: 44,
          end: 50,
          reason: 'Highlight on "highlight" affects underlying footage',
        },
      ]);
      // The zoom layer's run eases in, holds where the box fills the frame, and eases out.
      const zoomed = plan.segments.find(({ start }) => start === 4);
      expect(zoomed).toMatchObject({ kind: "source", end: 34 });
      const zoom = zoomed?.kind === "source" ? zoomed.zoom : undefined;
      expect(zoom?.map(({ scale }) => scale)).toContain(
        Number((1 / zoomBox.width).toFixed(6)),
      );
      const dissolve = { start: 50, frames: 24 };
      const under = [{ src: "a.mp4", grade: {} }];
      expect(plan.segments.find(({ start }) => start === 50)).toMatchObject({
        end: 62,
        src: "b.mp4",
        dissolve,
        under,
      });
      // The incoming clip's zoom starts with the clip, halfway through the dissolve.
      expect(plan.segments.find(({ start }) => start === 62)).toMatchObject({
        end: 74,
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
      expect([lookups(0), lookups(4)]).toEqual([1, 2]);
      const outputs = await Promise.all(
        (
          [
            [capture, "capture", undefined],
            [direct, "mixed", "libx264"],
            [gpu, "mixed", nvenc],
          ] as const
        ).map(async ([workers, renderer, encoder], index) => {
          const filename = `effects-${index}.mp4`;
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
          return state.outputPath;
        }),
      );
      const [referencePath, cpuPath] = outputs;
      await expectParity(cpuPath!, referencePath!, range.end);
      const [reference, ...mixed] = await Promise.all(outputs.map(decode));
      const [cpu] = mixed;
      // Mapping pixel indices instead of pixel centres moved the 2.5x hold 0.75 px up and left,
      // which doubled its difference from capture: 1.2/255 against 0.55.
      const size = WIDTH * HEIGHT * 3;
      let held = 0;
      for (let i = 10 * size; i < 29 * size; i++)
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
