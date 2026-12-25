import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRenderWorkers } from "../src/server/hyperframes/jobs";
import { browserExecutable } from "../src/server/hyperframes/render";
import { planDirectExport } from "../src/server/hyperframes/directPlan";
import {
  keyframesAttribute,
  keyframeStyle,
} from "../src/server/timeline/keyframes";
import type { Keyframes } from "../src/shared/timeline/schema";
import {
  BT709,
  HEIGHT,
  UNTAGGED_RGB,
  WIDTH,
  command,
  decode,
  source,
} from "./export-fixture";

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "moving, turning and fading pictures export from the sources as frame capture draws them",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-move-"));
    const scratchDir = `${root}-scratch`;
    const direct = createRenderWorkers({ scratchDir });
    const capture = createRenderWorkers({ scratchDir, directExport: false });
    try {
      await Promise.all([
        source(join(root, "a.mp4"), "640x360", "30", BT709, true),
        source(join(root, "b.mp4"), "640x360", "30", BT709),
      ]);
      await command([
        ...["ffmpeg", "-v", "error", "-i", join(root, "b.mp4")],
        ...["-vf", `select=eq(n\\,30),format=rgb24,${UNTAGGED_RGB}`],
        ...["-frames:v", "1", join(root, "still.png")],
      ]);
      const fps = { num: 30, den: 1 };
      const seconds = (frames: number) =>
        String(Math.round((frames / 30) * 1e6) / 1e6);
      const box =
        "position:absolute;inset:0;width:100%;height:100%;object-fit:contain";
      const motions: string[] = [];
      const clip = (
        id: string,
        track: number,
        [start, end]: [number, number],
        keyframes: Keyframes | null = null,
        { style = "", still = false, extra = "" } = {},
      ) => {
        const motion = keyframesAttribute(keyframes, fps);
        if (motion) motions.push(motion);
        const attributes = `id="${id}" style="${box}${style}" data-start="${seconds(start)}" data-duration="${seconds(end - start)}" data-track-index="${track}"${motion ? ` data-cutroom-keyframes="${motion}"` : ""}${extra}`;
        return still
          ? `<img class="clip" src="still.png" ${attributes}>`
          : `<video src="${track ? "b" : "a"}.mp4" muted data-media-start="${seconds(start)}" ${attributes}></video>`;
      };
      const end = 130;
      const clips = [
        // A shrinking shot slides away over the page colour, with an ease that overshoots.
        clip("alone", 0, [0, 30], {
          position: [
            { frame: 0, value: { x: 0, y: 0 }, ease: [0.3, -0.4, 0.6, 1.4] },
            { frame: 26, value: { x: 180, y: -70 }, ease: "linear" },
          ],
          scale: [
            { frame: 4, value: { x: 1, y: 1 }, ease: "ease-in-out" },
            { frame: 26, value: { x: 0.4, y: 0.4 }, ease: "linear" },
          ],
        }),
        clip("under", 0, [30, end]),
        // An inset pops in turning over another clip, rests, then fades out.
        clip("inset", 1, [34, 74], {
          position: [{ frame: 0, value: { x: 150, y: 80 }, ease: "linear" }],
          scale: [
            { frame: 0, value: { x: 0.05, y: 0.05 }, ease: "ease-out" },
            { frame: 8, value: { x: 0.45, y: 0.45 }, ease: "hold" },
          ],
          rotation: [
            { frame: 0, value: -40, ease: "ease-out" },
            { frame: 8, value: 6, ease: "hold" },
          ],
          opacity: [
            { frame: 28, value: 1, ease: "ease-in" },
            { frame: 39, value: 0, ease: "linear" },
          ],
        }),
        // A photo drifts in and out of focus over the clip, cropped.
        clip(
          "photo",
          1,
          [76, 100],
          {
            position: [
              { frame: 0, value: { x: -400, y: 10 }, ease: "ease-out" },
              { frame: 20, value: { x: -90.5, y: 10 }, ease: "linear" },
            ],
            opacity: [
              { frame: 0, value: 0.2, ease: "linear" },
              { frame: 12, value: 0.8, ease: "linear" },
            ],
          },
          {
            still: true,
            style: ";clip-path:inset(20px 60px 40px 0px);scale:0.6",
          },
        ),
        // The same photo grows until it hides the clip.
        clip(
          "push",
          1,
          [100, end],
          {
            scale: [
              { frame: 0, value: { x: 0.7, y: 0.7 }, ease: "linear" },
              { frame: 30, value: { x: 1.3, y: 1.3 }, ease: "linear" },
            ],
          },
          { still: true },
        ),
        `<div id="look" data-start="${seconds(60)}" data-duration="${seconds(end - 60)}" data-track-index="2" data-cutroom-adjustment data-color-grading='{"adjust":{"contrast":0.3}}'></div>`,
      ];
      const html = `<!doctype html>
<html lang="en"><head><meta charset="UTF-8">
<style>* { box-sizing: border-box; } html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; } body { background: #111111; } .stage { position: relative; width: 100%; height: 100%; overflow: hidden; }</style>${keyframeStyle(motions, fps)}</head>
<body><main id="main" data-composition-id="main" data-no-timeline data-width="${WIDTH}" data-height="${HEIGHT}" data-duration="0" class="stage">
${clips.join("\n")}
<audio id="voice" src="a.mp4" data-start="0" data-duration="${seconds(end)}" data-track-index="3"></audio>
</main></body></html>`;
      const plan = planDirectExport(html, fps, null);
      if ("reason" in plan) throw new Error(plan.reason);
      expect(
        plan.segments.filter(({ kind }) => kind === "capture"),
      ).toBeEmpty();
      await writeFile(join(root, "index.html"), html);
      const outputs = [];
      for (const [workers, renderer] of [
        [capture, "capture"],
        [direct, "direct"],
      ] as const) {
        const filename = `${renderer}.mp4`;
        const state = workers.start(
          {
            project: { id: "move", dir: root },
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
      const [a, b] = await Promise.all(outputs.map(decode));
      const size = WIDTH * HEIGHT * 3;
      expect(b!.length).toBe(end * size);
      expect(a!.length).toBe(end * size);
      for (let frame = 0; frame < end; frame++) {
        let difference = 0;
        for (let at = frame * size; at < (frame + 1) * size; at++)
          difference += Math.abs(a![at]! - b![at]!);
        expect(difference / size, `frame ${frame}`).toBeLessThan(3);
      }
    } finally {
      await Promise.all([direct.cancelAll(), capture.cancelAll()]);
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  300_000,
);
