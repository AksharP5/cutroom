import { expect } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRenderWorkers } from "../src/server/hyperframes/jobs";
import { browserExecutable } from "../src/server/hyperframes/render";
import {
  parseComposition,
  patchComposition,
} from "../src/server/timeline/composition";
import { applyAll, canonicalTimeline } from "../src/shared/timeline/apply";
import type { ClipOrigin } from "../src/shared/timeline/apply";
import { emptyTimelineSettings } from "../src/shared/timeline/schema";
import type { Fps } from "../src/shared/timeline/schema";
import { countingIds } from "./clip-ids";

export const ready =
  browserExecutable() && Bun.which("ffmpeg") && Bun.which("ffprobe");
export const thirty = { num: 30, den: 1 };
export const ntsc = { num: 30000, den: 1001 };

export async function command(args: string[]) {
  const child = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const [out, error, exit] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exit !== 0) throw new Error(error);
  return Buffer.from(out);
}

export const ffmpeg = (...args: string[]) =>
  command(["ffmpeg", "-v", "error", "-nostdin", ...args]);
export const probe = async (path: string, ...args: string[]) =>
  (
    await command([
      "ffprobe",
      "-v",
      "error",
      "-select_streams",
      "v:0",
      ...args,
      "-of",
      "csv=p=0",
      path,
    ])
  )
    .toString()
    .trim();

export async function source(
  path: string,
  rate: string,
  count: number,
  extra: string[] = [],
) {
  // Encode the source ordinal in eight black and white cells, before retiming or reordering.
  await ffmpeg(
    "-f",
    "lavfi",
    "-i",
    `nullsrc=s=96x54:r=${rate},geq=lum='if(mod(floor(N/pow(2,floor(X/12))),2),235,16)':cb=128:cr=128`,
    "-frames:v",
    String(count),
    "-c:v",
    "libx264",
    "-crf",
    "15",
    "-threads",
    "1",
    ...extra,
    path,
  );
}

export async function labels(path: string) {
  const cells = await ffmpeg(
    "-i",
    path,
    "-map",
    "0:v:0",
    "-vf",
    "crop=96:2:0:26,scale=8:1:flags=area,format=gray",
    "-fps_mode",
    "passthrough",
    "-f",
    "rawvideo",
    "pipe:1",
  );
  return Array.from({ length: cells.length / 8 }, (_, frame) =>
    cells
      .subarray(frame * 8, frame * 8 + 8)
      .reduce((label, value, bit) => label + (value > 128 ? 1 << bit : 0), 0),
  );
}

export const sequence = (
  count: number,
  at: (index: number) => number = (i) => i,
) => Array.from({ length: count }, (_, index) => at(index));
export const presentation = async (path: string) =>
  (await probe(path, "-show_entries", "frame=pts"))
    .split("\n")
    .filter(Boolean)
    .map((line) => Number(line.split(",")[0]));

export function html(
  src: string,
  fps: Fps,
  count: number,
  mediaStart = 0,
  attrs = "",
) {
  const duration = ((count * fps.den) / fps.num).toFixed(6);
  return `<!doctype html><html><head><style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden}.stage{position:relative;width:100%;height:100%}</style></head>
<body><main id="main" class="stage" data-composition-id="main" data-no-timeline data-width="96" data-height="54" data-fps="${fps.num}/${fps.den}" data-duration="${duration}">
<video id="picture" src="${src}" muted data-start="0" data-duration="${duration}" data-media-start="${mediaStart}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain" ${attrs}></video>
</main></body></html>`;
}

export function split(html: string) {
  const parsed = parseComposition(html, emptyTimelineSettings());
  const origins = new Map<string, ClipOrigin>();
  const timeline = canonicalTimeline(
    applyAll(
      parsed.timeline,
      [
        {
          type: "split",
          at: 59,
          clipIds: ["picture"],
          ids: { picture: ["tail"] },
        },
      ],
      { onCreate: (id, origin) => origins.set(id, origin), newId: countingIds },
    ),
  );
  return patchComposition(parsed, timeline, origins);
}

export async function fixture(
  run: (root: string, render: Render) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "export-picture-"));
  const scratchDir = root + "-scratch";
  const workerPath =
    process.env.GITHUB_ACTIONS === "true"
      ? join(import.meta.dir, "fixtures/picture-render-worker.ts")
      : undefined;
  const capture = createRenderWorkers({
    scratchDir,
    workerPath,
    directExport: false,
  });
  const direct = createRenderWorkers({ scratchDir, workerPath });
  let output = 0;
  try {
    await run(root, async (html, fps, expected, renderer, range, tryDirect) => {
      await writeFile(join(root, "index.html"), html);
      const filename = `output-${++output}.mp4`;
      const workers = tryDirect || renderer !== "capture" ? direct : capture;
      const state = workers.start(
        {
          project: { id: "picture-proof", dir: root },
          outputPath: join(root, filename),
          format: "mp4",
          fps,
          quality: "draft",
          jobId: filename,
        },
        { filename, directory: root, range: range ?? null },
      );
      const deadline = Date.now() + 150_000;
      while (state.status === "rendering" && Date.now() < deadline)
        await Bun.sleep(50);
      if (state.status === "rendering") {
        const stage = state.stage;
        await state.cancel();
        throw new Error(`Timed out exporting ${filename} at ${stage}.`);
      }
      if (state.error) throw new Error(state.error);
      expect(state.status).toBe("complete");
      expect(state.renderer).toBe(renderer);
      const actual = await labels(state.outputPath);
      expect(actual).toHaveLength(expected.length);
      const wrong = actual.findIndex(
        (label, index) => label !== expected[index],
      );
      expect(
        wrong,
        `${renderer} ${html.match(/src="([^"]+)"/)?.[1]} frame ${wrong + (range?.start ?? 0)} expected label ${expected[wrong]}, got ${actual[wrong]}`,
      ).toBe(-1);
    });
  } finally {
    await Promise.all(
      [root, scratchDir].map((path) =>
        rm(path, { recursive: true, force: true }),
      ),
    );
  }
}

type Render = (
  html: string,
  fps: Fps,
  expected: number[],
  renderer: "capture" | "direct" | "mixed",
  range?: { start: number; end: number },
  tryDirect?: boolean,
) => Promise<void>;
