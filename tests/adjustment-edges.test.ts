import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { z } from "zod";
import { createHyperframesApi } from "../src/server/hyperframes/api";
import { browserExecutable } from "../src/server/hyperframes/render";
import { createReviewService } from "../src/server/projects/review";
import { createProjectStore } from "../src/server/projects/store";

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "an adjustment layer grades exactly its own frames where its edges round up past a frame's time",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "adjustment-edges-"));
    const store = await createProjectStore({ dataDir: root });
    const api = createHyperframesApi(store, createReviewService(store));
    const app = new Hono().route("/api", api);
    try {
      const project = await store.create({
        name: "Edges",
        width: 320,
        height: 240,
        duration: 1,
      });
      // Frames 5 and 11 start at 0.1666… and 0.3666… s, just before the stored edges.
      await writeFile(
        join(project.path, "index.html"),
        `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0}</style></head><body><main data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="1" style="position:relative;width:320px;height:240px;overflow:hidden">
<div id="red" class="clip" data-start="0" data-duration="1" data-track-index="0" style="position:absolute;inset:0;background:#e03030"></div>
<div id="grade" class="clip" data-start="0.166667" data-duration="0.2" data-track-index="1" data-cutroom-adjustment data-color-grading='{"adjust":{"saturation":-1}}' style="position:absolute;inset:0"></div>
</main></body></html>`,
      );
      const { jobId } = z.object({ jobId: z.string() }).parse(
        await (
          await app.request(`/api/projects/${project.id}/export`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              range: { start: 0, end: 16 },
              format: "mov",
              directory: project.path,
              filename: "edges.mov",
            }),
          })
        ).json(),
      );
      const progress = await app.request(`/api/render/${jobId}/progress`);
      expect(await progress.text()).toContain('"status":"complete"');
      const decoded = Bun.spawnSync([
        "ffmpeg",
        "-v",
        "error",
        "-i",
        join(project.path, "edges.mov"),
        "-vf",
        "scale=1:1:flags=area,format=rgb24",
        "-f",
        "rawvideo",
        "pipe:1",
      ]).stdout;
      const graded = Array.from({ length: decoded.length / 3 }, (_, frame) =>
        decoded[frame * 3]! - decoded[frame * 3 + 1]! < 40 ? frame : -1,
      ).filter((frame) => frame >= 0);
      expect(decoded.length / 3).toBe(16);
      expect(graded).toEqual([5, 6, 7, 8, 9, 10]);
    } finally {
      await api.dispose();
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000,
);
