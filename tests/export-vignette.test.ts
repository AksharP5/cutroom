import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planDirectExport } from "../src/server/hyperframes/directPlan";
import { createRenderWorkers } from "../src/server/hyperframes/jobs";
import { browserExecutable } from "../src/server/hyperframes/render";
import {
  keyframesAttribute,
  keyframeStyle,
} from "../src/server/timeline/keyframes";
import {
  transitionAttributes,
  transitionStyle,
} from "../src/server/timeline/transitions";
import { writeGrade } from "../src/shared/timeline/grade";
import { BT709, decode, source } from "./export-fixture";

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg")).each([
  ["landscape", 640, 360],
  ["portrait", 360, 640],
])(
  "a %s clip's vignette darkens its picture before a crop, move or dissolve, as frame capture draws it",
  async (_, width, height) => {
    const root = await mkdtemp(join(tmpdir(), "export-vignette-"));
    const scratchDir = `${root}-scratch`;
    const direct = createRenderWorkers({ scratchDir });
    const capture = createRenderWorkers({ scratchDir, directExport: false });
    try {
      await source(join(root, "a.mp4"), `${width}x${height}`, "30", BT709);
      const fps = { num: 30, den: 1 };
      const seconds = (frames: number) => String(+(frames / 30).toFixed(6));
      const vignette = writeGrade({
        details: { vignette: 0.9, vignetteMidpoint: 0.2 },
      })!;
      const warm = writeGrade({
        adjust: { exposure: 0.2, temperature: 0.4 },
        details: { vignette: 0.7, vignetteMidpoint: 0.3 },
      })!;
      const position = (x: number, y: number) =>
        ` data-x="${x}" data-y="${y}" data-hf-edit-base-x="0" data-hf-edit-base-y="0"`;
      const motion = keyframesAttribute(
        {
          position: [
            { frame: 0, value: { x: -40, y: 0 }, ease: "linear" },
            { frame: 9, value: { x: 60, y: 30 }, ease: "linear" },
          ],
          scale: [
            { frame: 0, value: { x: 0.5, y: 0.5 }, ease: "linear" },
            { frame: 9, value: { x: 0.8, y: 0.8 }, ease: "linear" },
          ],
        },
        fps,
      )!;
      const dissolve = (edge: "in" | "out") =>
        transitionAttributes(
          edge,
          { kind: "dissolve", duration: 6, alignment: "center" },
          edge === "out",
          fps,
        )
          .map(([name, value]) => (value === null ? "" : ` ${name}="${value}"`))
          .join("");
      const half = `;clip-path:inset(0px ${width / 4}px 0px ${width / 4}px)`;
      const clips = [
        [0, 6, half, position(width / 4, 0), vignette],
        [
          6,
          12,
          `;clip-path:inset(0px 80px 0px 80px);scale:0.5`,
          position(-60, 80),
          warm,
        ],
        [12, 18, `${half};border-radius:40px`, "", vignette],
        [18, 24, ";scale:0.7;rotate:8deg;opacity:0.8", "", vignette],
        [24, 34, "", ` data-cutroom-keyframes="${motion}"`, vignette],
        [34, 43, "", dissolve("out"), warm],
        [37, 46, "", dissolve("in"), vignette],
      ] as const;
      const end = 46;
      const html = `<!doctype html>
<html lang="en"><head><meta charset="UTF-8">
<style>* { box-sizing: border-box; } html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; } body { background: #111111; } .stage { position: relative; width: 100%; height: 100%; overflow: hidden; }</style>${transitionStyle()}${keyframeStyle([motion], fps)}</head>
<body><main id="main" data-composition-id="main" data-no-timeline data-width="${width}" data-height="${height}" data-duration="0" class="stage">
${clips
  .map(
    ([start, end, style, attributes, grade], index) =>
      `<video id="c${index}" src="a.mp4" muted style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain${style}" data-start="${seconds(start)}" data-duration="${seconds(end - start)}" data-media-start="${seconds(start)}" data-track-index="${index === 6 ? 1 : 0}" data-color-grading="${grade.replaceAll('"', "&quot;")}"${attributes}></video>`,
  )
  .join("\n")}
</main></body></html>`;
      const plan = planDirectExport(html, fps, null);
      if ("reason" in plan) throw new Error(plan.reason);
      expect(plan.segments.map(({ kind }) => kind)).not.toContain("capture");
      await writeFile(join(root, "index.html"), html);
      const drawn = [];
      for (const [workers, renderer] of [
        [capture, "capture"],
        [direct, "direct"],
      ] as const) {
        const filename = `${renderer}.mp4`;
        const state = workers.start(
          {
            project: { id: "vignette", dir: root },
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
        drawn.push(await decode(state.outputPath));
      }
      const [reference, exported] = drawn;
      const size = width * height * 3;
      expect(reference!.length / size).toBe(end);
      expect(exported!.length / size).toBe(end);
      for (let frame = 0; frame < end; frame++) {
        const bias = [0, 0, 0];
        let difference = 0;
        for (let i = 0; i < size; i++) {
          const change =
            exported![frame * size + i]! - reference![frame * size + i]!;
          bias[i % 3]! += change;
          difference += Math.abs(change);
        }
        expect(difference / size, `frame ${frame} difference`).toBeLessThan(3);
        for (const channel of bias)
          expect(
            Math.abs((channel * 3) / size),
            `frame ${frame} bias`,
          ).toBeLessThan(1.5);
      }
    } finally {
      await Promise.all([direct.cancelAll(), capture.cancelAll()]);
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  240_000,
);
