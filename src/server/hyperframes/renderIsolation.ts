import { readFileSync, renameSync } from "node:fs";
import { mkdir, rename } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join, sep } from "node:path";
import { COLOR_GRADING_SOURCE_HIDDEN_ATTR } from "@hyperframes/core/color-grading";
import { setRenderHost } from "@hyperframes/engine/render-host";
import type {
  ChunkEncode,
  RenderHost,
  RenderProgress,
} from "@hyperframes/engine/render-host";
import { projectPath } from "../projects/path.ts";
import { HttpError } from "../../shared/errors.ts";
import { transitionSourceTimes } from "../timeline/transitionSource.ts";
import {
  AUDIO_SAMPLE_RATE,
  audioFrameSample,
  sampleGridAudio,
} from "./audioClock.ts";
import { useFreezeExportSources } from "./freezeSources.ts";
import { ExportStageError } from "./renderFailure.ts";
import { MEDIA_TRASH } from "../../shared/media.ts";
import { adjustmentCapture } from "./adjustmentCapture.ts";
import { spanIndex } from "../../shared/timeline/spanIndex.ts";
import { isolateCapturePage, previewPolicy } from "./isolation.ts";
import { captureBrowserArgs } from "./captureBrowserArgs.ts";
import { chromeSdrColourFilters } from "./videoColour.ts";
import { frameCacheSource } from "./frameCache.ts";
import { PARALLEL_ENCODES } from "./exportMemory.ts";
import { chromiumSocketPathFits } from "./ownedDirectories.ts";
import type { Fps } from "../../shared/timeline/schema.ts";
import type { ExportOptions } from "../../shared/export.ts";
import type { EncodedPart } from "./directExport.ts";

let rangeProgress: ((job: RenderProgress) => void) | undefined;
type SpanSlice = { index: number; startFrame: number; endFrame: number };
type FrameRange = { startFrame: number; endFrame: number };
let spliced:
  | { capture: { start: number; end: number }[]; parts: Promise<EncodedPart[]> }
  | undefined;

let rangeFrames: FrameRange | undefined;

/**
 * The composition frames the browser draws: a mixed export's capture runs, else the marked range.
 * Video pictures are extracted for these frames only.
 */
const captureFrames = (): { start: number; end: number }[] | undefined =>
  spliced?.capture ??
  (rangeFrames && [
    { start: rangeFrames.startFrame, end: rangeFrames.endFrame },
  ]);

/** Has a marked export capture only these runs, and take the frames between from `parts`. */
export function spliceSourceParts(
  capture: { start: number; end: number }[],
  parts: Promise<EncodedPart[]>,
) {
  // A failure is reported where the span awaits the parts, after its captures.
  parts.catch(() => {});
  spliced = { capture, parts };
}

/**
 * The frames one chunk capture walks when they are not contiguous. The chunk captures the
 * contiguous range from `base`, and capture index `base + k` draws composition frame `frames[k]`,
 * so one set of browsers loads the page once and seeks between runs.
 */
let listed:
  { base: number; frames: number[]; parts: EncodedPart[] } | undefined;

/** The composition frame a capture index draws. */
function capturedFrame(index: number) {
  if (!listed) return index;
  const frame = listed.frames[index - listed.base];
  if (frame === undefined)
    throw new Error(`Capture index ${index} is outside the listed frames.`);
  return frame;
}

/** Whether the chunk being captured walks a frame list, so it encodes one part per run. */
const capturesList = () => listed !== undefined;

/**
 * `renderChunk`'s encode stage. A listed capture holds every run's frames in one folder; each run
 * becomes its own closed-GOP part, encoded exactly as a chunk of that run alone would be.
 */
async function encodeCaptured<Input extends ChunkEncode>(
  input: Input,
  encode: (input: Input) => Promise<unknown>,
  gopFor: (frames: number) => number,
) {
  const capture = listed;
  if (!capture) return encode(input);
  const runs: { first: number; frames: number }[] = [];
  for (const [index, frame] of capture.frames.entries()) {
    const run = runs.at(-1);
    if (run && capture.frames[index - 1] === frame - 1) run.frames++;
    else runs.push({ first: index, frames: 1 });
  }
  const extension = input.captureImageFormat === "png" ? "png" : "jpg";
  const name = (index: number) =>
    `frame_${String(index).padStart(6, "0")}.${extension}`;
  const { job } = input;
  const total = capture.frames.length;
  let encoded = 0;
  const report = () => {
    job.currentStage = `Encoding frame ${encoded}/${total}`;
    job.stageProgress = { code: "encode", done: encoded, total };
    publishRangeProgress(job);
  };
  report();
  let next = 0;
  await Promise.all(
    Array.from(
      { length: Math.min(PARALLEL_ENCODES, runs.length) },
      async () => {
        while (next < runs.length) {
          const index = next++;
          const run = runs[index]!;
          const framesDir = `${input.framesDir}-run-${index}`;
          await mkdir(framesDir);
          for (let frame = 0; frame < run.frames; frame++)
            await rename(
              join(input.framesDir, name(run.first + frame)),
              join(framesDir, name(frame)),
            );
          const path = `${input.videoOnlyPath}.run-${String(index).padStart(4, "0")}.mp4`;
          // The run's own job copy keeps the chunk's counts; progress is reported across runs here.
          await encode({
            ...input,
            job: { ...job, totalFrames: 0 },
            framesDir,
            outputPath: path,
            videoOnlyPath: path,
            gopSize: gopFor(run.frames),
            chunkedEncodeSize: run.frames,
          });
          const start = capture.frames[run.first]!;
          capture.parts.push({ start, end: start + run.frames, path });
          encoded += run.frames;
          report();
        }
      },
    ),
  );
}

/** `renderSpan`'s chunk loop: captures what the browser must draw and returns every part in frame order. */
async function spanParts(
  slices: SpanSlice[],
  { startFrame, endFrame }: FrameRange,
  capture: (
    slice: SpanSlice,
    range: FrameRange,
    index: number,
  ) => Promise<string>,
) {
  const parts: { start: number; path: string }[] = [];
  for (const slice of slices) {
    const from = Math.max(slice.startFrame, startFrame);
    const to = Math.min(slice.endFrame, endFrame);
    if (to <= from) continue;
    if (!spliced) {
      parts.push({
        start: from,
        path: await capture(
          slice,
          { startFrame: from, endFrame: to },
          parts.length,
        ),
      });
      continue;
    }
    // Every run the browser draws in this slice, captured by one set of browsers.
    const frames: number[] = [];
    for (const run of spliced.capture)
      for (
        let frame = Math.max(from, run.start);
        frame < Math.min(to, run.end);
        frame++
      )
        frames.push(frame);
    if (!frames.length) continue;
    listed = { base: slice.startFrame, frames, parts: [] };
    try {
      await capture(
        slice,
        {
          startFrame: slice.startFrame,
          endFrame: slice.startFrame + frames.length,
        },
        parts.length,
      );
      parts.push(...listed.parts);
    } finally {
      listed = undefined;
    }
  }
  if (spliced) parts.push(...(await spliced.parts));
  return parts.sort((a, b) => a.start - b.start).map((part) => part.path);
}

let reportedAt = 0;
let reportedCode: RenderProgress["stageProgress"];

/** Native chunks have structured progress but no public callback option. */
function publishRangeProgress(job: RenderProgress) {
  if (!rangeProgress) return;
  const now = Date.now();
  const stage = job.stageProgress;
  if (
    stage?.code === reportedCode?.code &&
    stage?.done !== stage?.total &&
    now - reportedAt < 250
  )
    return;
  reportedAt = now;
  reportedCode = stage;
  rangeProgress(job);
}

function replaceOnce(
  source: string,
  before: string,
  after: string,
  file: string,
) {
  if (source.split(before).length !== 2)
    throw new Error(
      `Cutroom's render isolation no longer matches ${file}. Review the HyperFrames upgrade before exporting.`,
    );
  return source.replace(before, after);
}

/** Render-only additions to the HyperFrames browser runtime. */
export function renderCaptureRuntime(source: string, adjustment = false) {
  // Composite the graded canvas once. The image still supplies the decoded pixels
  // and can paint as a fallback until the grading canvas takes over.
  const hideGradedFrame = `video[${COLOR_GRADING_SOURCE_HIDDEN_ATTR}] + img.__render_frame__ { opacity: 0 !important; }`;
  return `${source}
;{
  const style = document.createElement("style");
  style.textContent = ${JSON.stringify(hideGradedFrame)};
  document.head.append(style);
${adjustment ? "window.__cutroomAdjustmentCapture = (" + adjustmentCapture.toString() + ")(" + spanIndex.toString() + ");" : ""}
}`;
}

/** Installs the render host and the remaining browser-launch hooks before loading the producer. */
export function registerRenderIsolation(
  sources: Record<string, string> = {},
  range?: {
    range:
      { fps: Fps; frames: NonNullable<ExportOptions["range"]> } | undefined;
    progress: (job: RenderProgress) => void;
    scratchDir: string;
    projectDir: string;
    scopedMedia?: boolean;
  },
  adjustment = false,
  /** Ramp audio runs the server prepared, by `runId`. */
  rampRuns: Record<string, string> = {},
) {
  rangeProgress = range?.range ? range.progress : undefined;
  rangeFrames = range?.range && {
    startFrame: range.range.frames.start,
    endFrame: range.range.frames.end,
  };
  for (const [name, version] of [
    ["@hyperframes/core", "0.9.26"],
    ["@puppeteer/browsers", "3.2.2"],
  ]) {
    const manifest: unknown = JSON.parse(
      readFileSync(
        new URL("../package.json", import.meta.resolve(name)),
        "utf8",
      ),
    );
    if (
      !manifest ||
      typeof manifest !== "object" ||
      !("version" in manifest) ||
      manifest.version !== version
    )
      throw new Error(
        `Cutroom's render isolation requires ${name} ${version}.`,
      );
  }
  const browserCwd =
    range && !chromiumSocketPathFits(range.scratchDir)
      ? range.scratchDir
      : undefined;
  const span = range?.range;
  setRenderHost({
    // rampSource imports the engine, so it loads only once the hooks below are registered.
    readRampAudio: async (read) =>
      (await import("./rampSource.ts")).readRampAudio(read),
    transformSource: (path, read) =>
      transitionSourceTimes(useFreezeExportSources(sources[path] ?? read())),
    transformCompiledHtml: async (html, projectDir, entryFile, variables) => {
      const { rebaseCompiledImageVariables } =
        await import("./imageVariables.ts");
      return rebaseCompiledImageVariables(
        html,
        projectDir,
        entryFile,
        variables,
      );
    },
    captureRuntime: (source) => renderCaptureRuntime(source, adjustment),
    finalizeMedia: async (before, after, html, subCompositions) => {
      const { bindPicturePlacement } = await import("./capturePictures.ts");
      bindPicturePlacement(before.videos, after.videos, html, subCompositions);
      after.audios = sampleGridAudio(
        after.audios,
        html,
        subCompositions,
        before.audios,
        rampRuns,
      );
    },
    audioDuration: (frames, fps) =>
      audioFrameSample(frames, fps) / AUDIO_SAMPLE_RATE,
    resolveCaptureAsset: async (root, path) => {
      try {
        return await projectPath({ path: root }, path);
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        if (error.status === 404) return null;
        return new Response(error.message, { status: error.status });
      }
    },
    captureHeaders: (url) => {
      const { origin } = new URL(url);
      return {
        "Content-Security-Policy": previewPolicy(origin + "/"),
        "Connection-Allowlist": "(" + JSON.stringify(origin + "/*") + ")",
        "X-DNS-Prefetch-Control": "off",
        "Access-Control-Allow-Origin": "null",
        "X-Content-Type-Options": "nosniff",
      };
    },
    ...(span && {
      span: {
        fps: span.fps,
        scratchDir: range.scratchDir,
        deferVideoExtraction: adjustment || Boolean(range.scopedMedia),
        useSourceDimensions: Boolean(range.scopedMedia),
        includeProjectFile: async (projectDir, path) => {
          // The editor updates its own state while the export copies the project.
          const [name] = path.split(sep, 1);
          if (name === MEDIA_TRASH || name === ".cutroom") return false;
          await projectPath({ path: projectDir }, path);
          return true;
        },
        mixAudio: async (plan, run) => {
          const { mixRangeAudio } = await import("./rangeAudio.ts");
          return mixRangeAudio(plan, span, run).catch((error: unknown) => {
            throw new ExportStageError("process_audio", error);
          });
        },
        reportProgress: publishRangeProgress,
        renderParts: spanParts,
        capturesList,
        encodeCaptured,
        assemble: async ({
          format,
          parts,
          videoPath,
          audioPath,
          outputPath,
          range,
          signal,
          stitchMp4,
        }) => {
          try {
            if (format === "mp4") await stitchMp4(parts, videoPath);
            else if (parts.length === 1) renameSync(parts[0]!, videoPath);
            else
              throw new Error(
                `A ${format} range rendered ${parts.length} parts; it should render one.`,
              );
            const { alignRangeAudio } = await import("./rangeAudio.ts");
            await alignRangeAudio({
              videoPath,
              audioPath,
              outputPath,
              fps: span.fps,
              frames: { start: range.startFrame, end: range.endFrame },
              signal,
            });
          } catch (error) {
            throw new ExportStageError("assemble", error);
          }
        },
      },
    }),
    browserArgs: captureBrowserArgs,
    preparePage: isolateCapturePage,
    capturedFrame,
    planPictures: async (video, path, fps, timelineEnd, signal) => {
      // It imports the engine, so it loads only once the hooks are registered.
      const pictures = await import("./capturePictures.ts");
      const plan = await pictures.capturePictures(
        video,
        path,
        range?.projectDir,
        fps,
        timelineEnd,
        captureFrames(),
        signal,
      );
      return (
        plan && {
          lookup: plan.lookup,
          count: plan.ordinals.length,
          cacheKey: plan.cacheKey,
          extract: (input) => pictures.extractPictures({ ...input, plan }),
        }
      );
    },
    // A span's plan keeps each clip's pictures in a folder named after it.
    picturesPerClip: Boolean(range?.range),
    sdrColourFilters: chromeSdrColourFilters,
    // Keeps full chroma in intermediate JPEGs for every delivery format.
    fullChromaJpeg: true,
    // The server prunes under an exclusive lock. An age-based sweep during capture can remove
    // files the current render still needs.
    prunesExtractionCache: true,
    ...(range?.range && {
      extractionCacheSource: (path: string) =>
        frameCacheSource(path, range.projectDir),
    }),
    ...(adjustment && {
      beforeFrame: async (page, time) => {
        await page.evaluate(
          (time) =>
            (
              window as Window & {
                __cutroomAdjustmentCapture?: ReturnType<
                  typeof adjustmentCapture
                >;
              }
            ).__cutroomAdjustmentCapture?.render(time),
          time,
        );
      },
    }),
  } satisfies RenderHost &
    Required<
      Omit<RenderHost, "span" | "beforeFrame" | "extractionCacheSource">
    >);
  registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      // Puppeteer starts each Chromium in its own session. Keeping it in the worker's
      // process group lets a stopped export take its browsers with it, even when the
      // worker is killed before Puppeteer's exit handlers can run.
      if (url.endsWith("/@puppeteer/browsers/lib/launch.js")) {
        let source = replaceOnce(
          String(loaded.source),
          "opts.detached ??= process.platform !== 'win32';",
          "opts.detached ??= false;",
          url,
        );
        // Linux gives the browser a short name for the same on-disk scratch directory.
        if (browserCwd)
          source = replaceOnce(
            source,
            "            env,\n            stdio,\n        });",
            `            env: { ...env, TMPDIR: "/proc/self/cwd" },\n            cwd: ${JSON.stringify(browserCwd)},\n            stdio,\n        });`,
            url,
          );
        return { ...loaded, source };
      }
      return loaded;
    },
  });
}
