// Modified by Cutroom. See THIRD_PARTY_NOTICES.md.
import {
  REFERENCE_BACKGROUND_FIELD,
  referenceBackgroundResult,
  type ReferenceBackgroundResult,
} from "@hyperframes/engine";
import { renderHost } from "@hyperframes/engine/render-host";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ChunkSliceJson } from "../render/stages/freezePlan.js";
import { assertChunksShareCaptureMode } from "./assemble.js";
import { writeStitchedMp4 } from "./mp4Stitch.js";
import { plan, type DistributedRenderConfig } from "./plan.js";
import { renderChunk } from "./renderChunk.js";
import { RenderCancelledError } from "../renderOrchestrator.js";
import { removeWorkDir } from "./removeWorkDir.js";

export interface RenderSpanResult extends ReferenceBackgroundResult {
  startFrame: number;
  endFrame: number;
  framesEncoded: number;
}

export class RenderSpanUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RenderSpanUnsupportedError";
  }
}

/** The frames `[startFrame, endFrame)` of a `totalFrames` timeline that `[startSeconds, endSeconds)` covers. */
export function spanFrameRange(
  startSeconds: number,
  endSeconds: number | undefined,
  fps: number,
  totalFrames: number,
): { startFrame: number; endFrame: number } {
  const startFrame = Math.round(startSeconds * fps);
  const endFrame = Math.min(
    endSeconds === undefined ? totalFrames : Math.round(endSeconds * fps),
    totalFrames,
  );
  if (!(endFrame > startFrame)) {
    throw new RenderSpanUnsupportedError(
      `The range ${startSeconds}s to ${endSeconds ?? "the end"}s holds no frame: the composition has ${totalFrames} frames at ${fps} fps (${totalFrames / fps}s).`,
    );
  }
  return { startFrame, endFrame };
}

/** A span plans and captures in this process, so the container font guards and Lambda plan cap do not apply. */
export function spanPlanConfig(config: DistributedRenderConfig): DistributedRenderConfig {
  return {
    ...config,
    rejectOnSystemFonts: false,
    failClosedFontFetch: false,
    planDirSizeLimitBytes: Number.MAX_SAFE_INTEGER,
  };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new RenderCancelledError("render_cancelled", "user_cancelled");
}

/** Renders `[startSeconds, endSeconds)` as a standalone mp4 from 0, with that span's audio, by chunk sub-ranges. */
export async function renderSpan(
  projectDir: string,
  config: DistributedRenderConfig,
  span: { startSeconds: number; endSeconds?: number },
  outputPath: string,
  options: { allowOutsideProjectAssets?: boolean; includeOutsideScripts?: boolean } = {},
): Promise<RenderSpanResult> {
  const host = renderHost().span;
  const format = config.format;
  if (format !== "mp4" && !(host && (format === "mov" || format === "webm"))) {
    throw new RenderSpanUnsupportedError(
      `--start/--end render mp4 only; ${config.format} is not supported for a range.`,
    );
  }
  if (config.cfr === true) {
    throw new RenderSpanUnsupportedError("--start/--end cannot be combined with a cfr re-encode.");
  }
  const spanFps = host ? host.fps.num / host.fps.den : config.fps;
  const workDir = mkdtempSync(join(host?.scratchDir ?? tmpdir(), "hf-render-span-"));
  // A host's audio mixes while its frames capture. Either one failing stops the other.
  const stop = new AbortController();
  const abortSignal = host
    ? AbortSignal.any([stop.signal, ...(config.abortSignal ? [config.abortSignal] : [])])
    : config.abortSignal;
  let audio: Promise<string | null> | undefined;
  let audioFailure: unknown;
  try {
    const planDir = join(workDir, "plan");
    const partsDir = join(workDir, "parts");
    mkdirSync(partsDir, { recursive: true });
    const audioDir = join(workDir, "audio", "mix");
    mkdirSync(audioDir, { recursive: true });
    const planned = await plan(projectDir, spanPlanConfig({ ...config, abortSignal }), planDir, {
      chunksCarryAudio: !host,
      ...(host && {
        audioBeside: {
          workDir: audioDir,
          started: (mix) => {
            audio = mix.catch((error: unknown) => {
              audioFailure ??= error;
              stop.abort();
              throw error;
            });
            audio.catch(() => {});
          },
        },
      }),
      deferVideoExtraction: host?.deferVideoExtraction,
      allowOutsideProjectAssets: options.allowOutsideProjectAssets,
      includeOutsideScripts: options.includeOutsideScripts,
    });
    const { startFrame, endFrame } = spanFrameRange(
      span.startSeconds,
      span.endSeconds,
      spanFps,
      planned.totalFrames,
    );
    const slices = JSON.parse(
      readFileSync(join(planDir, "meta", "chunks.json"), "utf-8"),
    ) as ChunkSliceJson[];
    const partModes: string[] = [];
    const partLaunchModes: (string | undefined)[] = [];
    const capture = async (
      slice: Pick<ChunkSliceJson, "index">,
      range: { startFrame: number; endFrame: number },
      index: number,
    ) => {
      throwIfAborted(abortSignal);
      const part = join(partsDir, `part-${String(index).padStart(4, "0")}.${format}`);
      const { captureMode, launchCaptureMode } = await renderChunk(planDir, slice.index, part, {
        frameRange: range,
        projectDir,
        ...(abortSignal && { signal: abortSignal }),
      });
      partModes.push(captureMode);
      partLaunchModes.push(launchCaptureMode);
      return part;
    };
    if (host) {
      const range = { startFrame, endFrame };
      const parts = await host.renderParts(slices, range, capture);
      const audioPath = (await audio) ?? null;
      throwIfAborted(config.abortSignal);
      await host.assemble({
        format,
        parts,
        videoPath: join(workDir, `range.${format}`),
        audioPath,
        outputPath,
        range,
        signal: config.abortSignal,
        stitchMp4: writeStitchedMp4,
      });
    } else {
      const parts: string[] = [];
      for (const slice of slices) {
        const range = {
          startFrame: Math.max(slice.startFrame, startFrame),
          endFrame: Math.min(slice.endFrame, endFrame),
        };
        if (range.endFrame <= range.startFrame) continue;
        parts.push(await capture(slice, range, parts.length));
      }
      throwIfAborted(config.abortSignal);
      assertChunksShareCaptureMode(partModes, parts.length, { launchModes: partLaunchModes });
      await writeStitchedMp4(parts, outputPath, undefined, config.abortSignal);
    }
    return {
      ...referenceBackgroundResult(planned[REFERENCE_BACKGROUND_FIELD]),
      startFrame,
      endFrame,
      framesEncoded: endFrame - startFrame,
    };
  } catch (error) {
    throwIfAborted(config.abortSignal);
    throw audioFailure ?? error;
  } finally {
    stop.abort();
    await audio?.catch(() => {});
    removeWorkDir(workDir);
  }
}
