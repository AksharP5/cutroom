import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRenderWorkers } from "../src/server/hyperframes/jobs";
import { browserExecutable } from "../src/server/hyperframes/render";
import { probeNvenc } from "../src/server/hyperframes/nvenc";
import {
  keyframesAttribute,
  keyframeStyle,
} from "../src/server/timeline/keyframes";
import {
  transitionAttributes,
  transitionStyle,
} from "../src/server/timeline/transitions";
import { planDirectExport } from "../src/server/hyperframes/directPlan";
import {
  WIDTH,
  HEIGHT,
  command,
  BT709,
  UNTAGGED_RGB,
  source,
  decode,
  expectParity,
  frameNumber,
  project,
} from "./export-fixture";
import type { Drawn } from "./export-fixture";

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a see-through logo that pops in and fades out exports over footage and a photo as frame capture draws it",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-logo-"));
    const scratchDir = `${root}-scratch`;
    const direct = createRenderWorkers({ scratchDir });
    const capture = createRenderWorkers({ scratchDir, directExport: false });
    try {
      await source(join(root, "a.mp4"), "640x360", "30", BT709, true);
      await command([
        "ffmpeg",
        ...["-v", "error", "-i", join(root, "a.mp4")],
        ...["-vf", `format=rgb24,${UNTAGGED_RGB}`, "-frames:v", "1"],
        join(root, "photo.png"),
      ]);
      await command([
        "ffmpeg",
        ...["-v", "error", "-f", "lavfi", "-i"],
        "color=c=0xe07020:s=300x300,format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lt(hypot(X-150,Y-150),140),200,0)'",
        ...["-frames:v", "1", join(root, "logo.png")],
      ]);
      const fps = { num: 30, den: 1 };
      const motion = keyframesAttribute(
        {
          scale: [
            { frame: 0, value: { x: 0.05, y: 0.05 }, ease: "ease-out" },
            { frame: 6, value: { x: 0.3, y: 0.3 }, ease: "linear" },
          ],
        },
        fps,
      )!;
      const fade = transitionAttributes(
        "out",
        { kind: "dissolve", duration: 4, alignment: "end" },
        true,
        fps,
      )
        .map(([name, value]) => (value === null ? "" : ` ${name}="${value}"`))
        .join("");
      const box =
        "position:absolute;inset:0;width:100%;height:100%;object-fit:contain";
      const end = 50;
      const html = `<!doctype html>
<html lang="en"><head><meta charset="UTF-8">
<style>* { box-sizing: border-box; } html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; } body { background: #111111; } .stage { position: relative; width: 100%; height: 100%; overflow: hidden; }</style>${transitionStyle()}${keyframeStyle([motion], fps)}</head>
<body><main id="main" data-composition-id="main" data-no-timeline data-width="${WIDTH}" data-height="${HEIGHT}" data-duration="0" class="stage">
<video id="a" src="a.mp4" muted style="${box}" data-start="0" data-duration="${36 / 30}" data-media-start="0" data-track-index="0"></video>
<img id="photo" class="clip" src="photo.png" style="${box}" data-start="${36 / 30}" data-duration="${14 / 30}" data-track-index="0">
<img id="logo" class="clip" src="logo.png" style="${box}" data-x="180" data-y="90" data-hf-edit-base-x="0" data-hf-edit-base-y="0" data-start="${4 / 30}" data-duration="${46 / 30}" data-track-index="1" data-cutroom-keyframes="${motion}"${fade}>
<audio id="voice" src="a.mp4" data-start="0" data-duration="${end / 30}" data-track-index="1"></audio>
</main></body></html>`;
      await writeFile(join(root, "index.html"), html);
      const outputs = [];
      for (const [workers, renderer] of [
        [capture, "capture"],
        [direct, "layered"],
      ] as const) {
        const filename = `${renderer}.mp4`;
        const state = workers.start(
          {
            project: { id: "logo", dir: root },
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
      await expectParity(outputs[1]!, outputs[0]!, end);
      const [layered, captured] = await Promise.all(outputs.map(decode));
      // The logo is a small part of the frame, so its middle is compared on its own.
      const size = WIDTH * HEIGHT * 3;
      for (let frame = 4; frame < end; frame++) {
        let difference = 0;
        for (let row = 250; row < 290; row++)
          for (
            let i = (row * WIDTH + 480) * 3;
            i < (row * WIDTH + 520) * 3;
            i++
          )
            difference += Math.abs(
              layered![frame * size + i]! - captured![frame * size + i]!,
            );
        expect(difference / (40 * 40 * 3), `frame ${frame} logo`).toBeLessThan(
          5,
        );
      }
    } finally {
      await Promise.all([direct.cancelAll(), capture.cancelAll()]);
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
