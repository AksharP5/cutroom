import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { ExportStageSchema } from "../../shared/export.ts";
import { localOverlay, overlayCache, type Overlay } from "./overlayCache.ts";

const Event = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("progress"),
    stage: z.string(),
    stageProgress: ExportStageSchema.optional(),
  }),
  z.object({ type: z.literal("error"), message: z.string() }),
  z.object({ type: z.literal("complete") }),
]);
type Progress = Extract<z.infer<typeof Event>, { type: "progress" }>;

/** The span renderer's capture hooks are process-local, so the transparent span
 * renders in its own process, beside the source encoders or before frame capture. */
export async function renderForeground(
  input: Overlay & {
    cache: boolean;
    scratchDir: string;
    browsers: number;
    signal: AbortSignal;
    progress: (event: Progress) => void;
  },
) {
  const { projectDir, entryFile, scratchDir, fps, signal, browsers } = input;
  signal.throwIfAborted();
  await mkdir(scratchDir);
  const layer = localOverlay(input);
  const { html, start, end, holds } = layer;
  const cacheError = (error: unknown) => {
    signal.throwIfAborted();
    console.warn("Could not cache the transparent overlay:", error);
  };
  const cache =
    input.cache && (await overlayCache(layer, signal).catch(cacheError));
  const restored = join(scratchDir, "cached.mov");
  if (cache && (await cache.restore(restored).catch(cacheError)))
    return { path: restored, start: input.start, reused: true };
  signal.throwIfAborted();
  const outputPath = join(scratchDir, "layer.mov");
  const child = spawn(
    process.execPath,
    [
      ...process.execArgv,
      fileURLToPath(new URL("./renderWorker.ts", import.meta.url)),
    ],
    {
      stdio: ["pipe", "pipe", "inherit"],
      signal,
      env: {
        ...process.env,
        PRODUCER_MAX_WORKERS: String(browsers),
        PRODUCER_MIN_PARALLEL_FRAMES: String(Number.MAX_SAFE_INTEGER),
        // Holds already skip an overlay's unchanged frames, and HyperFrames' own check for
        // static frames can stall a Library block's capture for minutes before giving up.
        HF_STATIC_DEDUP: "false",
      },
    },
  );
  let error: string | undefined;
  const exited = new Promise<number | null>((resolve) => {
    child.on("error", (cause) => {
      error ??= cause.message;
    });
    child.once("close", resolve);
  });
  child.stdin.on("error", (cause) => {
    error ??= cause.message;
  });
  child.stdin.end(
    JSON.stringify({
      projectDir,
      outputPath,
      options: { format: "mov", quality: "high", entryFile, fps },
      sources: { ...input.sources, [join(projectDir, entryFile)]: html },
      holds,
      range: { start, end },
      scratchDir,
      gpu: false,
      scopedMedia: true,
    }),
  );
  let complete = false;
  let code: number | null;
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      if (!line.startsWith("CUTROOM_RENDER:")) continue;
      const event = Event.parse(
        JSON.parse(line.slice("CUTROOM_RENDER:".length)),
      );
      if (event.type === "progress") input.progress(event);
      if (event.type === "error") error = event.message;
      if (event.type === "complete") complete = true;
    }
  } finally {
    code = await exited;
  }
  signal.throwIfAborted();
  if (error || !complete || code !== 0)
    throw new Error(error ?? "The transparent overlay render did not finish.");
  if (cache) await cache.save(outputPath).catch(cacheError);
  signal.throwIfAborted();
  return { path: outputPath, start: input.start, reused: false };
}
