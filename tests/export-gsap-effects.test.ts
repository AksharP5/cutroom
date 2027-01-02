import { expect, test } from "bun:test";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserExecutable } from "../src/server/hyperframes/render";
import { createRenderWorkers } from "../src/server/hyperframes/jobs";

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "an export plays GSAP effects registered after the timeline, and leaves out a removed timeline",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-"));
    const scratchDir = `${root}-scratch`;
    const workers = createRenderWorkers({ scratchDir });
    try {
      await copyFile(
        join(process.cwd(), "node_modules/gsap/dist/gsap.min.js"),
        join(root, "gsap.min.js"),
      );
      const band = (id: string) =>
        `<div id="${id}" style="height:40px;background:#000"></div>`;
      await writeFile(
        join(root, "index.html"),
        `<!doctype html><html><head><meta charset="utf-8"><script src="gsap.min.js"></script></head><body style="margin:0"><main data-composition-id="main" data-width="160" data-height="120" data-fps="30" data-duration="0.5" style="width:160px;height:120px">${band("tween")}${band("nested")}${band("removed")}</main><script>
const tl = gsap.timeline({ paused: true });
const white = { backgroundColor: "#fff", duration: 0.1 };
gsap.registerEffect({ name: "light", extendTimeline: true, effect: (target) => gsap.to(target, white) });
gsap.registerEffect({ name: "lightLater", extendTimeline: true, effect: (target) => gsap.timeline().to(target, white) });
const removed = gsap.timeline().to("#removed", white);
tl.light("#tween", {}, 0).lightLater("#nested", {}, 0).add(removed, 0);
tl.remove(removed);
window.__timelines = { main: tl };
</script></body></html>`,
      );
      const outputPath = join(root, "effects.webm");
      const state = workers.start(
        {
          project: { id: "effects", dir: root },
          outputPath,
          format: "webm",
          fps: { num: 30, den: 1 },
          quality: "draft",
          jobId: "effects",
        },
        { filename: "effects.webm", directory: root, range: null },
      );
      while (state.status === "rendering") await Bun.sleep(50);
      expect(state.error).toBeUndefined();
      const ffmpeg = Bun.spawn(
        [
          ...["ffmpeg", "-v", "error", "-i", outputPath],
          ...["-vf", "select=eq(n\\,12),scale=1:3:flags=area"],
          ...["-pix_fmt", "gray", "-f", "rawvideo", "-"],
        ],
        { stdout: "pipe" },
      );
      const bands = [...(await new Response(ffmpeg.stdout).bytes())];
      expect(bands.map((value) => value > 128)).toEqual([true, true, false]);
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  60000,
);
