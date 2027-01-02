import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRenderWorkers } from "../src/server/hyperframes/jobs";

/** Exports a 160x120, half-second film of three bands, and says which are white near its end. */
export async function exportedWhiteBands(files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), "export-"));
  const scratchDir = `${root}-scratch`;
  const workers = createRenderWorkers({ scratchDir });
  try {
    await copyFile(
      join(process.cwd(), "node_modules/gsap/dist/gsap.min.js"),
      join(root, "gsap.min.js"),
    );
    for (const [name, html] of Object.entries(files))
      await writeFile(join(root, name), html);
    const outputPath = join(root, "film.webm");
    const state = workers.start(
      {
        project: { id: "film", dir: root },
        outputPath,
        format: "webm",
        fps: { num: 30, den: 1 },
        quality: "draft",
        jobId: "film",
      },
      { filename: "film.webm", directory: root, range: null },
    );
    while (state.status === "rendering") await Bun.sleep(50);
    if (state.status !== "complete") throw new Error(state.error);
    const ffmpeg = Bun.spawn(
      [
        ...["ffmpeg", "-v", "error", "-i", outputPath],
        ...["-vf", "select=eq(n\\,12),scale=1:3:flags=area"],
        ...["-pix_fmt", "gray", "-f", "rawvideo", "-"],
      ],
      { stdout: "pipe" },
    );
    const bands = [...(await new Response(ffmpeg.stdout).bytes())];
    return bands.map((value) => value > 128);
  } finally {
    await workers.cancelAll();
    await rm(root, { recursive: true, force: true });
    await rm(scratchDir, { recursive: true, force: true });
  }
}
