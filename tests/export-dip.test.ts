import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRenderWorkers } from "../src/server/hyperframes/jobs";
import { defaultTitle } from "../src/shared/timeline/title";
import { browserExecutable } from "../src/server/hyperframes/render";
import { planDirectExport } from "../src/server/hyperframes/directPlan";
import { titleAttributes, titleStyle } from "../src/server/timeline/titles";
import {
  transitionAttributes,
  transitionStyle,
} from "../src/server/timeline/transitions";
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
  "dips to black, empty frames and a title over nothing export from the sources as frame capture draws them",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-dip-"));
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
      const dip = (edge: "in" | "out", duration: number) =>
        transitionAttributes(
          edge,
          { kind: "dip", duration, alignment: "center" },
          false,
          fps,
        )
          .map(([name, value]) => (value === null ? "" : ` ${name}="${value}"`))
          .join("");
      const clip = (
        id: string,
        track: number,
        [start, end]: [number, number],
        extra = "",
        style = "",
      ) =>
        `<video id="${id}" src="${track ? "b" : "a"}.mp4" muted style="${box}${style}" data-start="${seconds(start)}" data-duration="${seconds(end - start)}" data-media-start="${seconds(start)}" data-track-index="${track}"${extra}></video>`;
      const grade = ` data-color-grading="${JSON.stringify({ adjust: { exposure: 0.4, contrast: 0.2 } }).replaceAll('"', "&quot;")}"`;
      const end = 100;
      const html = `<!doctype html>
<html lang="en"><head><meta charset="UTF-8">
<style>* { box-sizing: border-box; } html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; } body { background: #111111; } .stage { position: relative; width: 100%; height: 100%; overflow: hidden; }</style>${transitionStyle()}${titleStyle([])}</head>
<body><main id="main" data-composition-id="main" data-no-timeline data-width="${WIDTH}" data-height="${HEIGHT}" data-duration="0" class="stage">
${[
  // An odd dip into a graded clip, then an even one into a photo under a look.
  clip("a", 0, [0, 27], dip("out", 15)),
  clip("b", 0, [12, 52], grade + dip("in", 15) + dip("out", 12)),
  `<img id="photo" class="clip" src="still.png" style="${box}" data-start="${seconds(40)}" data-duration="${seconds(22)}" data-track-index="0"${dip("in", 12)}>`,
  // An inset dips out over the clip beneath, which shows once the inset hides.
  // Nothing shows for five frames, then only a title.
  clip("c", 0, [62, 90]),
  `<div id="card" class="clip" data-start="${seconds(95)}" data-duration="${seconds(end - 95)}" data-track-index="1"${titleAttributes(
    { ...defaultTitle(fps), size: 200 },
    fps,
  )
    .map(([name, value]) => (value === null ? "" : ` ${name}="${value}"`))
    .join("")}>CARD</div>`,
  clip("inset", 1, [62, 84], dip("out", 16), ";scale:0.5"),
  `<div id="look" data-start="${seconds(44)}" data-duration="${seconds(end - 44)}" data-track-index="2" data-cutroom-adjustment data-color-grading='{"adjust":{"exposure":0.5}}'></div>`,
].join("\n")}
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
        [direct, "layered"],
      ] as const) {
        const filename = `${renderer}.mp4`;
        const state = workers.start(
          {
            project: { id: "dip", dir: root },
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
        expect(difference / size, `frame ${frame}`).toBeLessThan(2.5);
      }
    } finally {
      await Promise.all([direct.cancelAll(), capture.cancelAll()]);
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  300_000,
);
