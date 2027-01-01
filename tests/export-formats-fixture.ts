import { expect } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createRenderWorkers } from "../src/server/hyperframes/jobs";
import { browserExecutable } from "../src/server/hyperframes/render";
import type { ExportFormat } from "../src/shared/export";
import type { Fps } from "../src/shared/timeline/schema";

const WIDTH = 320;
const HEIGHT = 180;

export async function command(args: string[]) {
  const child = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const [bytes, error, code] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(error);
  return Buffer.from(bytes);
}

/**
 * Two seconds at 30 fps over a page background the starter also paints: an orange box that
 * appears at 0.5 s and stays, a half-transparent green box, a white circle and a tone.
 */
export async function project() {
  const root = await mkdtemp(join(tmpdir(), "export-formats-"));
  await command([
    "ffmpeg",
    ...["-v", "error", "-f", "lavfi", "-i"],
    "sine=frequency=440:sample_rate=48000:duration=2",
    join(root, "tone.wav"),
  ]);
  await writeFile(
    join(root, "index.html"),
    `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;overflow:hidden;background:#111}
.box{position:absolute;top:20px;width:60px;height:60px}
#title{left:20px;background:#ff8000}
#half{left:100px;background:#00ff00;opacity:.5}
#dot{position:absolute;left:200px;top:40px;width:100px;height:100px;border-radius:50%;background:#fff}
</style></head><body><main data-composition-id="main" data-width="${WIDTH}" data-height="${HEIGHT}" data-fps="30" data-duration="2" style="position:relative;width:${WIDTH}px;height:${HEIGHT}px">
<div id="title" class="clip box" data-start="0.5" data-duration="1.5" data-track-index="0"></div>
<div id="half" class="clip box" data-start="0" data-duration="2" data-track-index="1"></div>
<div id="dot" class="clip" data-start="0" data-duration="2" data-track-index="2"></div>
<audio id="tone" class="clip" src="tone.wav" data-start="0" data-duration="2" data-track-index="3"></audio>
</main></body></html>`,
  );
  return root;
}

export async function render(
  root: string,
  name: string,
  options: {
    format: ExportFormat;
    fps?: Fps;
    range?: { start: number; end: number } | null;
    outputResolution?: "landscape";
    frameCache?: string;
    gifTransparent?: boolean;
  },
) {
  const workers = createRenderWorkers({
    scratchDir: `${root}-scratch`,
    frameCache: options.frameCache
      ? { dir: options.frameCache, maxBytes: 16 * 1024 ** 2 }
      : undefined,
  });
  const filename = `${name}.${options.format}`;
  const state = workers.start(
    {
      project: { id: "formats", dir: root },
      outputPath: join(root, filename),
      format: options.format,
      fps: options.fps ?? { num: 30, den: 1 },
      quality: "standard",
      jobId: name,
      outputResolution: options.outputResolution,
    },
    {
      filename,
      directory: root,
      range: options.range ?? null,
      gifTransparent: options.gifTransparent,
    },
  );
  const deadline = Date.now() + 120_000;
  while (state.status === "rendering" && Date.now() < deadline)
    await Bun.sleep(50);
  expect(state.error).toBeUndefined();
  expect(state.status).toBe("complete");
  return join(root, filename);
}

const Streams = z.object({
  streams: z.array(
    z.object({
      codec_type: z.string(),
      codec_name: z.string(),
      profile: z.string().optional(),
      pix_fmt: z.string().optional(),
      color_space: z.string().optional(),
      color_transfer: z.string().optional(),
      color_primaries: z.string().optional(),
      color_range: z.string().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      tags: z.record(z.string(), z.string()).optional(),
    }),
  ),
});
export const webmColor = {
  color_space: "bt709",
  color_transfer: "iec61966-2-1",
  color_primaries: "bt709",
  color_range: "tv",
};

export const probe = async (path: string) =>
  Streams.parse(
    JSON.parse(
      String(
        await command([
          "ffprobe",
          ...["-v", "error", "-show_streams", "-of", "json", path],
        ]),
      ),
    ),
  ).streams;

/** Every frame as RGBA, decoded the way an editor reads the file's alpha. */
export async function frames(path: string, width = WIDTH, height = HEIGHT) {
  const bytes = await command([
    "ffmpeg",
    "-v",
    "error",
    // FFmpeg's own VP9 decoder drops the alpha layer; libvpx reads it.
    ...(path.endsWith(".webm") ? ["-c:v", "libvpx-vp9"] : []),
    "-i",
    path,
    // Decode WebM as BT.709 even when its tags are missing.
    ...(path.endsWith(".webm")
      ? ["-vf", "scale=in_color_matrix=bt709:in_range=tv"]
      : []),
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgba",
    "-",
  ]);
  const size = width * height * 4;
  expect(bytes.length % size).toBe(0);
  return Array.from({ length: bytes.length / size }, (_, index) => {
    const frame = bytes.subarray(index * size, (index + 1) * size);
    return {
      at: (x: number, y: number) => {
        const offset = (y * width + x) * 4;
        return [...frame.subarray(offset, offset + 4)] as [
          number,
          number,
          number,
          number,
        ];
      },
      frame,
    };
  });
}

/** A pixel laid over pure blue, as an editor composites an overlay. */
export const overBlue = ([r, g, b, a]: [number, number, number, number]) => [
  Math.round((r * a) / 255),
  Math.round((g * a) / 255),
  Math.round((b * a + 255 * (255 - a)) / 255),
];
export const near = (actual: number[], expected: number[], tolerance: number) =>
  actual.every(
    (value, index) => Math.abs(value - expected[index]!) <= tolerance,
  );

export const ready = browserExecutable() && Bun.which("ffmpeg");
