import { renameSync } from "node:fs";
import { mkdir, rename } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { COLOR_GRADING_SOURCE_HIDDEN_ATTR } from "@hyperframes/core/color-grading";
import { setRenderHost } from "@hyperframes/engine/render-host";
import type {
  ChunkEncode,
  RenderHost,
  RenderProgress,
} from "@hyperframes/engine/render-host";
import { projectFolderPath } from "./renderPaths.ts";
import { mountedCaptions } from "../captions/mounted.ts";
import { projectPath } from "../projects/path.ts";
import { rebasePreviewSceneSources } from "../projects/sceneSources.ts";
import { HttpError } from "../../shared/errors.ts";
import { transitionSourceTimes } from "../timeline/transitionSource.ts";
import {
  AUDIO_SAMPLE_RATE,
  audioFrameSample,
  sampleGridAudio,
} from "./audioClock.ts";
import { useFreezeExportSources } from "./freezeSources.ts";
import { mixSceneSound } from "./sceneSound.ts";
import { dropSilentVersions } from "./silentVersions.ts";
import { ExportStageError } from "./renderFailure.ts";
import { MEDIA_TRASH, mediaKind } from "../../shared/media.ts";
import { adjustmentCapture } from "./adjustmentCapture.ts";
import { spanIndex } from "../../shared/timeline/spanIndex.ts";
import { solidBlurs, solidFilter } from "./solidBlurs.ts";
import {
  holdCaptureSound,
  isolateCapturePage,
  previewPolicy,
} from "./isolation.ts";
import { captureBrowserArgs } from "./captureBrowserArgs.ts";
import { chromeSdrColourFilters } from "./videoColour.ts";
import { frameCacheSource } from "./frameCache.ts";
import { PARALLEL_ENCODES } from "./exportMemory.ts";
import { registerPuppeteerLaunch } from "./puppeteerLaunch.ts";
import type { Fps } from "../../shared/timeline/schema.ts";
import type { ExportOptions, ExportQuality } from "../../shared/export.ts";
import type { EncodedPart } from "./directExport.ts";
import { NvencError, type NvencSettings } from "./nvenc.ts";

let rangeProgress: ((job: RenderProgress) => void) | undefined;
type SpanSlice = { index: number; startFrame: number; endFrame: number };
type FrameRange = { startFrame: number; endFrame: number };
let spliced:
  | {
      capture: { start: number; end: number }[];
      parts: Promise<EncodedPart[]>;
      nvenc?: NvencSettings;
      /** Captured runs encoding at once. */
      encoders: number;
    }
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

/**
 * Has a marked export capture only these runs, and take the frames between from `parts`. The runs
 * join those parts without re-encoding, so with `nvenc` they encode with NVENC at its settings too.
 */
export function spliceSourceParts(
  capture: { start: number; end: number }[],
  parts: Promise<EncodedPart[]>,
  nvenc?: NvencSettings,
  encoders = PARALLEL_ENCODES,
) {
  // A failure is reported where the span awaits the parts, after its captures.
  parts.catch(() => {});
  spliced = { capture, parts, nvenc, encoders };
}

/**
 * The frames one chunk capture walks when they are not contiguous. The chunk captures the
 * contiguous range from `base`, and capture index `base + k` draws composition frame `frames[k]`,
 * so one set of browsers loads the page once and seeks between runs.
 */
type Holds = { frames: number[]; fps: Fps; signal: AbortSignal };
let listed:
  | ({ base: number; frames: number[] } & (
      | { parts: EncodedPart[] }
      | { holdTo: number; fps: Fps; signal: AbortSignal }
    ))
  | undefined;

/** The composition frame a capture index draws. */
function capturedFrame(index: number) {
  if (!listed) return index;
  const frame = listed.frames[index - listed.base];
  if (frame === undefined)
    throw new Error(`Capture index ${index} is outside the listed frames.`);
  return frame;
}

/** Whether the host maps the captured frames back to their delivery positions. */
const capturesList = () => listed !== undefined;

/**
 * `renderChunk`'s encode stage. A listed capture holds every run's frames in one folder. Sparse
 * caption states expand to one layer; mixed footage makes a closed-GOP part per captured run.
 */
async function encodeCaptured<Input extends ChunkEncode>(
  input: Input,
  encode: (input: Input) => Promise<unknown>,
  gopFor: (frames: number) => number,
) {
  const capture = listed;
  if (!capture) return encode(input);
  if ("holdTo" in capture) {
    const directory = join(input.framesDir, "..");
    const samples = join(directory, "caption-samples.mov");
    await encode({ ...input, outputPath: samples, videoOnlyPath: samples });
    const { holdProRes } = await import("./holdProRes.ts");
    await holdProRes({
      samples,
      directory,
      output: input.videoOnlyPath,
      frames: capture.frames,
      end: capture.holdTo,
      fps: capture.fps,
      repeat: true,
      signal: capture.signal,
    });
    return;
  }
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
  const nvenc = spliced?.nvenc;
  // HyperFrames encodes with the GPU encoder it detects, which must be the one the parts used.
  if (nvenc) {
    const { getCachedGpuEncoder } = await import("@hyperframes/engine");
    const found = await getCachedGpuEncoder();
    if (found !== "nvenc")
      throw new ExportStageError(
        "encode",
        new NvencError(
          `HyperFrames found ${found ?? "no GPU encoder"}, not NVENC.`,
        ),
      );
  }
  const total = capture.frames.length;
  let encoded = 0;
  const report = () => {
    job.currentStage = `Encoding frame ${encoded}/${total}`;
    job.progress = 75 + (15 * encoded) / total;
    job.stageProgress = { code: "encode", done: encoded, total };
    publishRangeProgress(job);
  };
  report();
  let next = 0;
  await Promise.all(
    Array.from(
      {
        length: Math.min(spliced?.encoders ?? PARALLEL_ENCODES, runs.length),
      },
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
            job: {
              ...job,
              totalFrames: 0,
              ...(nvenc && { config: { ...job.config, useGpu: true } }),
            },
            ...(nvenc && {
              preset: { ...input.preset, preset: nvenc.preset },
              effectiveQuality: nvenc.quality,
            }),
            framesDir,
            outputPath: path,
            videoOnlyPath: path,
            gopSize: gopFor(run.frames),
            chunkedEncodeSize: run.frames,
          }).catch((error: unknown) => {
            throw new ExportStageError(
              "encode",
              nvenc && error instanceof Error
                ? new NvencError(error.message, { cause: error })
                : error,
            );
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
  holds: Holds | undefined,
) {
  const parts: { start: number; path: string }[] = [];
  for (const slice of slices) {
    const from = Math.max(slice.startFrame, startFrame);
    const to = Math.min(slice.endFrame, endFrame);
    if (to <= from) continue;
    if (!spliced) {
      const frames = holds && [
        from,
        ...holds.frames.filter((frame) => frame > from && frame < to),
      ];
      if (holds && frames && frames.length < to - from)
        listed = {
          ...holds,
          base: slice.startFrame,
          frames,
          holdTo: to,
        };
      try {
        const path = await capture(
          slice,
          listed
            ? {
                startFrame: listed.base,
                endFrame: listed.base + listed.frames.length,
              }
            : { startFrame: from, endFrame: to },
          parts.length,
        );
        parts.push({ start: from, path });
      } finally {
        listed = undefined;
      }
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
  if (listed && stage?.code === "encode" && stage.done === undefined) return;
  if (
    stage?.code === reportedCode?.code &&
    stage?.done !== 0 &&
    stage?.done !== stage?.total &&
    now - reportedAt < 250
  )
    return;
  reportedAt = now;
  reportedCode = stage;
  rangeProgress(job);
}

/** Render-only additions to the HyperFrames browser runtime. */
export function renderCaptureRuntime(
  source: string,
  adjustment = false,
  transparent = false,
) {
  // Composite the graded canvas once. The image still supplies the decoded pixels
  // and can paint as a fallback until the grading canvas takes over.
  const hideGradedFrame = `video[${COLOR_GRADING_SOURCE_HIDDEN_ATTR}] + img.__render_frame__ { opacity: 0 !important; }`;
  return `${source}
;{
  const style = document.createElement("style");
  style.textContent = ${JSON.stringify(hideGradedFrame)};
  document.head.append(style);
${adjustment ? "window.__cutroomAdjustmentCapture = (" + adjustmentCapture.toString() + ")(" + spanIndex.toString() + "," + solidFilter.toString() + "," + transparent + ");" : ""}
}`;
}

/** Installs the render host and the remaining browser-launch hooks before loading the producer. */
export function registerRenderIsolation(
  project: {
    dir?: string;
    originalDir?: string;
    sources?: Record<string, string>;
  } = {},
  range?: {
    range:
      { fps: Fps; frames: NonNullable<ExportOptions["range"]> } | undefined;
    progress: (job: RenderProgress) => void;
    scratchDir: string;
    projectDir: string;
    scopedMedia?: boolean;
    holds?: Holds;
    quality: ExportQuality;
    webm?: boolean;
    opaqueFrames?: boolean;
    /** Whether the export keeps what the page leaves clear. */
    transparent?: boolean;
    deliveryLoudness?: RenderHost["deliveryLoudness"];
  },
  adjustment = false,
  /** Ramp audio runs the server prepared, by `runId`. */
  rampRuns: Record<string, string> = {},
  /** Which videos' frames are extracted lossless, within the disk they may take. */
  videoFrameFormat: NonNullable<RenderHost["videoFrameFormat"]> = async () =>
    undefined,
) {
  rangeProgress = range?.range ? range.progress : undefined;
  rangeFrames = range?.range && {
    startFrame: range.range.frames.start,
    endFrame: range.range.frames.end,
  };
  registerPuppeteerLaunch(range?.scratchDir);
  const span = range?.range;
  const originalDir = project.originalDir;
  // The sound mixes while the browser draws. Drawing is the step to show until it is done.
  let drawing: "waiting" | "running" | "done" = "waiting";
  let mixing: RenderProgress | undefined;
  const reportMix = (job: RenderProgress | undefined) => {
    mixing = job;
    if (!job || drawing === "running") return;
    publishRangeProgress(drawing === "done" ? { ...job, progress: 95 } : job);
  };
  setRenderHost({
    // rampSource imports the engine, so it loads only once the hooks below are registered.
    readRampAudio: async (read) =>
      (await import("./rampSource.ts")).readRampAudio(read),
    transformSource: (path, read) => {
      const html = transitionSourceTimes(
        dropSilentVersions(
          useFreezeExportSources(project.sources?.[path] ?? read()),
        ),
      );
      return project.dir
        ? rebasePreviewSceneSources(
            html,
            project.dir,
            relative(project.dir, path),
            { siblingsOnly: true },
          )
        : html;
    },
    transformMount: mountedCaptions,
    transformCompiledHtml: async (html, projectDir, entryFile, variables) => {
      const { rebaseCompiledImageVariables } =
        await import("./imageVariables.ts");
      return mixSceneSound(
        rebaseCompiledImageVariables(
          solidBlurs(html),
          projectDir,
          entryFile,
          variables,
        ),
      );
    },
    captureRuntime: (source) =>
      renderCaptureRuntime(source, adjustment, range?.transparent),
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
    aacBitrate: range && range.quality !== "draft" ? "384k" : "192k",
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
    ...(range?.deliveryLoudness && {
      deliveryLoudness: range.deliveryLoudness,
    }),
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
          // The render reads video and audio from the project in place.
          const kind = mediaKind(path)?.kind;
          return kind !== "video" && kind !== "audio";
        },
        mixAudio: async (plan, run) => {
          const { mixRangeAudio, rangeAudioProgress } =
            await import("./rangeAudio.ts");
          const onProgress = rangeAudioProgress(20, 25, reportMix);
          return mixRangeAudio(
            plan,
            span,
            (stage) => run({ ...stage, onProgress }),
            range.webm ? "webm" : "m4a",
          )
            .catch((error: unknown) => {
              throw new ExportStageError("process_audio", error);
            })
            .finally(() => reportMix(undefined));
        },
        reportProgress: publishRangeProgress,
        renderParts: async (slices, rangeFrames, capture) => {
          drawing = "running";
          const parts = await spanParts(
            slices,
            rangeFrames,
            capture,
            range.holds,
          );
          drawing = "done";
          reportMix(mixing);
          return parts;
        },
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
          publishRangeProgress({
            progress: 96,
            currentStage: "Assembling",
            stageProgress: { code: "assemble" },
          });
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
          samples: plan.samples,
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
    opaqueFrames: range?.opaqueFrames ?? false,
    videoFrameFormat,
    // The server prunes under an exclusive lock. An age-based sweep during capture can remove
    // files the current render still needs.
    prunesExtractionCache: true,
    ...(range &&
      (span || originalDir) && {
        extractionCacheSource: (path: string) => {
          const source = span ? frameCacheSource(path, range.projectDir) : path;
          // Each render has a new working folder. Cache under the same recording across renders.
          return originalDir
            ? projectFolderPath(source, range.projectDir, originalDir)
            : source;
        },
      }),
    beforeFrame: async (page, time) => {
      await holdCaptureSound(page);
      if (!adjustment) return;
      await page.evaluate(
        (time) =>
          (
            window as Window & {
              __cutroomAdjustmentCapture?: ReturnType<typeof adjustmentCapture>;
            }
          ).__cutroomAdjustmentCapture?.render(time),
        time,
      );
    },
  } satisfies RenderHost &
    Required<
      Omit<RenderHost, "span" | "extractionCacheSource" | "deliveryLoudness">
    >);
}
