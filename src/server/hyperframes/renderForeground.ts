import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { ExportStageSchema } from "../../shared/export.ts";
import type { Fps } from "../../shared/timeline/schema.ts";
import { framesPerBrowser } from "./exportMemory.ts";
import { capturedFrames } from "./holdProRes.ts";
import {
  createOverlayCacheBatch,
  overlayCache,
  type Overlay,
} from "./overlayCache.ts";

const Event = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("progress"),
    index: z.int().nonnegative().optional(),
    stage: z.string(),
    stageProgress: ExportStageSchema.optional(),
  }),
  z.object({
    type: z.literal("overlay-complete"),
    index: z.int().nonnegative(),
    outputPath: z.string(),
  }),
  z.object({
    type: z.literal("overlay-fallback"),
    index: z.int().nonnegative(),
    video: z.boolean(),
  }),
  z.object({
    type: z.literal("overlay-error"),
    index: z.int().nonnegative(),
    overlay: z.string(),
    message: z.string(),
  }),
  z.object({ type: z.literal("error"), message: z.string() }),
  z.object({ type: z.literal("complete") }),
]);

export type ForegroundProgress = {
  type: "progress";
  stage: string;
  stageProgress?: z.infer<typeof ExportStageSchema>;
};

export type ForegroundSpanInput = {
  overlay: string;
  html: string;
  sources: Record<string, string>;
  holds?: number[];
  start: number;
  end: number;
  scratchDir: string;
};

export type ForegroundResult = {
  path: string;
  start: number;
  reused: boolean;
};

export class ForegroundOverlayError extends Error {
  readonly overlay: string;
  constructor(overlay: string, message: string) {
    super(message);
    this.overlay = overlay;
  }
}

const workerScript = () =>
  fileURLToPath(new URL("./renderWorker.ts", import.meta.url));

function spawnOverlayWorker(browsers: number, signal: AbortSignal) {
  return spawn(process.execPath, [...process.execArgv, workerScript()], {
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
  });
}

async function renderForegroundFallback(input: {
  projectDir: string;
  entryFile: string;
  fps: Fps;
  browsers: number;
  signal: AbortSignal;
  span: ForegroundSpanInput;
  outputPath: string;
  progress: (event: ForegroundProgress) => void;
}) {
  const { projectDir, entryFile, fps, browsers, signal, span, outputPath } =
    input;
  const child = spawnOverlayWorker(browsers, signal);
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
      sources: { ...span.sources, [join(projectDir, entryFile)]: span.html },
      holds: span.holds,
      range: { start: span.start, end: span.end },
      scratchDir: span.scratchDir,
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
      if (event.type === "progress")
        input.progress({
          type: "progress",
          stage: event.stage,
          stageProgress: event.stageProgress,
        });
      if (event.type === "error") error = event.message;
      if (event.type === "complete") complete = true;
    }
  } finally {
    code = await exited;
  }
  signal.throwIfAborted();
  if (error || !complete || code !== 0)
    throw new ForegroundOverlayError(
      span.overlay,
      error ?? "The transparent overlay render did not finish.",
    );
}

/**
 * Draws the longest scenes first, as many at once as `browsers` allows. Each gets browsers for its
 * share of the frames left, so a long scene is not still drawing alone in one when the rest are done.
 * Starting a browser takes about as long as drawing a short scene, so no scene takes a second one
 * that would keep the last of them waiting.
 */
export async function shareBrowsers<T extends { frames: number }>(
  scenes: readonly T[],
  browsers: number,
  signal: AbortSignal,
  draw: (scene: T, browsers: number, signal: AbortSignal) => Promise<void>,
) {
  const stop = new AbortController();
  const either = AbortSignal.any([signal, stop.signal]);
  const drawing = new Set<Promise<void>>();
  let free = browsers;
  let left = scenes.reduce((sum, { frames }) => sum + frames, 0);
  let waiting = scenes.length;
  try {
    for (const scene of scenes.toSorted((a, b) => b.frames - a.frames)) {
      waiting--;
      const share = Math.max(
        1,
        Math.min(
          waiting < free ? free - waiting : browsers,
          Math.round((browsers * scene.frames) / left),
          Math.ceil(scene.frames / framesPerBrowser),
        ),
      );
      left -= scene.frames;
      while (free < share) await Promise.race(drawing);
      either.throwIfAborted();
      free -= share;
      const task = draw(scene, share, either).then(() => {
        free += share;
        drawing.delete(task);
      });
      drawing.add(task);
    }
    await Promise.all(drawing);
  } catch (error) {
    stop.abort();
    await Promise.allSettled(drawing);
    throw error;
  }
}

/**
 * Splits scenes into queues of about equal length, each drawn by one warm process. A scene longer
 * than an even share leaves fewer queues, so the spare browsers can help draw it.
 */
export function sceneQueues<T extends { frames: number }>(
  scenes: readonly T[],
  browsers: number,
) {
  const sorted = scenes.toSorted((a, b) => b.frames - a.frames);
  const total = sorted.reduce((sum, { frames }) => sum + frames, 0);
  const queues = Array.from(
    {
      length: sorted.length
        ? Math.min(
            browsers,
            sorted.length,
            Math.ceil(total / sorted[0]!.frames),
          )
        : 0,
    },
    () => ({ frames: 0, scenes: [] as T[] }),
  );
  for (const scene of sorted) {
    const shortest = queues.reduce((a, b) => (b.frames < a.frames ? b : a));
    shortest.frames += scene.frames;
    shortest.scenes.push(scene);
  }
  for (const queue of queues)
    queue.scenes = scenes.filter((scene) => queue.scenes.includes(scene));
  return queues;
}

/**
 * Captures all uncached transparent overlays for an export in one isolated worker process
 * with a shared Chromium browser and asset server, while restoring hits from cache up front
 * and saving each newly rendered overlay to cache as soon as it finishes.
 */
export async function renderForegroundBatch(input: {
  projectDir: string;
  entryFile: string;
  fps: Fps;
  cache: boolean;
  browsers: number;
  /** Browsers that draw scenes without video at once, shared between the scenes. */
  sceneBrowsers: number;
  scratchDir: string;
  signal: AbortSignal;
  spans: ForegroundSpanInput[];
  progress: (index: number, event: ForegroundProgress) => void;
  onOverlayDone?: (index: number, result: ForegroundResult) => void;
}): Promise<ForegroundResult[]> {
  const { projectDir, entryFile, fps, signal, browsers, spans } = input;
  signal.throwIfAborted();
  if (!spans.length) return [];

  const cacheError = (error: unknown) => {
    signal.throwIfAborted();
    console.warn("Could not cache the transparent overlay:", error);
  };
  const cacheBatch = input.cache
    ? createOverlayCacheBatch(projectDir)
    : undefined;
  const results: Array<ForegroundResult | undefined> = Array.from({
    length: spans.length,
  });

  type UncachedEntry = {
    index: number;
    span: ForegroundSpanInput;
    outputPath: string;
    cache: Awaited<ReturnType<typeof overlayCache>> | false | undefined;
  };
  /** Whether a layer's scripts are known to draw any frame alike, whichever was drawn before it. */
  const isContained = (cache: UncachedEntry["cache"]) =>
    !!cache && cache.contained;
  const uncached: UncachedEntry[] = [];
  const uncachedByIndex = new Map<number, UncachedEntry>();

  for (const [index, span] of spans.entries()) {
    signal.throwIfAborted();
    await mkdir(span.scratchDir, { recursive: true });
    const cache = input.cache
      ? ((await overlayCache(
          {
            html: span.html,
            sources: span.sources,
            holds: span.holds,
            start: span.start,
            end: span.end,
            projectDir,
            entryFile,
            fps,
          },
          signal,
          cacheBatch,
        ).catch(cacheError)) ?? undefined)
      : false;
    const restored = join(span.scratchDir, "cached.mov");
    if (cache && (await cache.restore(restored).catch(cacheError))) {
      const done: ForegroundResult = {
        path: restored,
        start: span.start,
        reused: true,
      };
      results[index] = done;
      input.onOverlayDone?.(index, done);
      continue;
    }
    const entry: UncachedEntry = {
      index,
      span,
      outputPath: join(span.scratchDir, "layer.mov"),
      cache,
    };
    uncached.push(entry);
    uncachedByIndex.set(index, entry);
  }

  if (!uncached.length) {
    return results as ForegroundResult[];
  }

  signal.throwIfAborted();
  const scenes: { index: number; video: boolean }[] = [];
  /** Draws layers one after another in a single process, and lists those it cannot draw in `scenes`. */
  const drawBatch = async (
    entries: UncachedEntry[],
    browsers: number,
    scratchDir: string,
    signal: AbortSignal,
  ) => {
    await mkdir(scratchDir, { recursive: true });
    const child = spawnOverlayWorker(browsers, signal);
    let error: string | undefined;
    let overlayError: { overlay: string; message: string } | undefined;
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
        overlayBatch: {
          projectDir,
          entryFile,
          fps,
          browsers,
          scratchDir,
          overlays: entries.map(({ index, span, outputPath, cache }) => ({
            index,
            overlay: span.overlay,
            html: span.html,
            sources: span.sources,
            holds: span.holds,
            contained: isContained(cache),
            start: span.start,
            end: span.end,
            outputPath,
            scratchDir: span.scratchDir,
          })),
        },
      }),
    );

    let complete = false;
    let code: number | null;
    let currentIndex = entries[0]!.index;
    try {
      for await (const line of createInterface({ input: child.stdout })) {
        if (!line.startsWith("CUTROOM_RENDER:")) continue;
        const event = Event.parse(
          JSON.parse(line.slice("CUTROOM_RENDER:".length)),
        );
        if (event.type === "progress") {
          const index = event.index ?? currentIndex;
          currentIndex = index;
          input.progress(index, {
            type: "progress",
            stage: event.stage,
            stageProgress: event.stageProgress,
          });
        } else if (event.type === "overlay-complete") {
          const entry = uncachedByIndex.get(event.index);
          if (entry) {
            if (entry.cache) {
              await entry.cache.save(event.outputPath).catch(cacheError);
            }
            const done: ForegroundResult = {
              path: event.outputPath,
              start: entry.span.start,
              reused: false,
            };
            results[event.index] = done;
            input.onOverlayDone?.(event.index, done);
          }
        } else if (event.type === "overlay-fallback") {
          scenes.push({ index: event.index, video: event.video });
        } else if (event.type === "overlay-error") {
          overlayError = { overlay: event.overlay, message: event.message };
        } else if (event.type === "error") {
          error = event.message;
        } else if (event.type === "complete") {
          complete = true;
        }
      }
    } finally {
      code = await exited;
    }

    signal.throwIfAborted();
    if (overlayError)
      throw new ForegroundOverlayError(
        overlayError.overlay,
        overlayError.message,
      );
    if (error || !complete || code !== 0) {
      const failed =
        entries.find(({ index }) => !results[index])?.span.overlay ??
        entries[0]!.span.overlay;
      throw new ForegroundOverlayError(
        failed,
        error ?? "The transparent overlay render did not finish.",
      );
    }
  };

  const contained = uncached.filter(({ cache }) => isContained(cache));
  const others = uncached.filter((entry) => !contained.includes(entry));
  if (others.length)
    await drawBatch(
      others,
      browsers,
      join(input.scratchDir, "overlay-batch"),
      signal,
    );
  await shareBrowsers(
    sceneQueues(
      contained.map((entry) => ({
        entry,
        frames: capturedFrames(entry.span).length,
      })),
      input.sceneBrowsers,
    ),
    input.sceneBrowsers,
    signal,
    ({ scenes }, browsers, signal) =>
      drawBatch(
        scenes.map(({ entry }) => entry),
        browsers,
        join(input.scratchDir, `overlay-batch-${scenes[0]!.entry.index}`),
        signal,
      ),
  );

  const draw = async (index: number, browsers: number, signal: AbortSignal) => {
    const entry = uncachedByIndex.get(index)!;
    await renderForegroundFallback({
      projectDir,
      entryFile,
      fps,
      browsers,
      signal,
      span: entry.span,
      outputPath: entry.outputPath,
      progress: (event) => input.progress(index, event),
    });
    if (entry.cache) {
      await entry.cache.save(entry.outputPath).catch(cacheError);
    }
    signal.throwIfAborted();
    const done: ForegroundResult = {
      path: entry.outputPath,
      start: entry.span.start,
      reused: false,
    };
    results[index] = done;
    input.onOverlayDone?.(index, done);
  };
  await shareBrowsers(
    scenes.flatMap(({ index, video }) => {
      const { start, end } = spans[index]!;
      return video ? [] : [{ index, frames: end - start }];
    }),
    input.sceneBrowsers,
    signal,
    ({ index }, browsers, signal) => draw(index, browsers, signal),
  );
  // A scene with video holds its frames too, so these keep the whole budget to themselves.
  for (const { index, video } of scenes)
    if (video) await draw(index, browsers, signal);

  return results as ForegroundResult[];
}

/** The span renderer's capture hooks are process-local, so the transparent span
 * renders in its own process, beside the source encoders or before frame capture. */
export async function renderForeground(
  input: Overlay & {
    cache: boolean;
    scratchDir: string;
    browsers: number;
    signal: AbortSignal;
    progress: (event: ForegroundProgress) => void;
  },
): Promise<ForegroundResult> {
  const [result] = await renderForegroundBatch({
    projectDir: input.projectDir,
    entryFile: input.entryFile,
    fps: input.fps,
    cache: input.cache,
    browsers: input.browsers,
    sceneBrowsers: input.browsers,
    scratchDir: input.scratchDir,
    signal: input.signal,
    spans: [
      {
        overlay: "overlay",
        html: input.html,
        sources: input.sources,
        holds: input.holds,
        start: input.start,
        end: input.end,
        scratchDir: input.scratchDir,
      },
    ],
    progress: (_index, event) => input.progress(event),
  });
  return result!;
}
