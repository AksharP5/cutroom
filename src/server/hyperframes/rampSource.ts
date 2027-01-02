import { mkdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  extractAudioMetadata,
  exactAudioRead,
  runFfmpeg,
  runFfprobe,
} from "@hyperframes/engine";
import type { RenderHost } from "@hyperframes/engine";
import {
  decodableAudioStream,
  matroskaAudioStart,
  misstatesPcmByteRate,
} from "@hyperframes/parsers/media-streams";
import { sourceTimeAt } from "@hyperframes/core";
import type { RateSpec } from "@hyperframes/core";
import { z } from "zod";
import { localMediaInputOptions } from "../media/input.ts";
import { prepareRampRun, prepareStretch, sliceRun } from "./rampAudio.ts";
import { AUDIO_SAMPLE_RATE } from "../../shared/timeline/piece.ts";
import { runSourceTime } from "../../shared/timeline/rampRuns.ts";
import type { RampRun, RunSlice } from "../../shared/timeline/rampRuns.ts";

const clockProbe = z.object({
  streams: z.array(
    z.object({
      codec_type: z.string().optional(),
      codec_name: z.string().optional(),
      start_time: z.string().optional(),
      channels: z.number().optional(),
      bits_per_sample: z.number().optional(),
      bits_per_raw_sample: z.string().optional(),
      bit_rate: z.string().optional(),
      sample_rate: z.string().optional(),
      disposition: z.object({ attached_pic: z.number().optional() }).optional(),
    }),
  ),
  format: z.object({ format_name: z.string().optional() }),
});

/** The longest 24-bit stereo sound a WAV can hold, leaving room for FFmpeg's own metadata. */
const MAX_DEEP_SECONDS = 0xffff_0000 / (48_000 * 6);

/** FFmpeg's pitch-preserving tempo, in the same 0.5x to 2x stages as the HyperFrames mixer. */
function tempoFilters(playbackRate: number) {
  const stages: number[] = [];
  let rest = playbackRate;
  for (; rest < 0.5; rest /= 0.5) stages.push(0.5);
  for (; rest > 2; rest /= 2) stages.push(2);
  if (rest !== 1) stages.push(rest);
  const tempo = stages.map((stage) => `atempo=${Number(stage.toFixed(6))}`);
  // On 16-bit samples the filter cuts each result short instead of rounding it.
  return tempo.length ? ["aformat=sample_fmts=flt", ...tempo] : [];
}

/** Reads a local source's audio as stereo 48 kHz PCM on the clock the preview and export mixers use. */
async function localDecoder(
  source: string,
  signal?: AbortSignal,
  timeout?: number,
  sourceEnd = Infinity,
) {
  const probe = clockProbe.parse(
    JSON.parse(
      await runFfprobe(
        source,
        [
          ...localMediaInputOptions,
          "-show_entries",
          "stream=codec_type,codec_name,start_time,channels,bits_per_sample,bits_per_raw_sample,bit_rate,sample_rate:stream_disposition=attached_pic:format=format_name",
          "-of",
          "json",
        ],
        signal,
      ),
    ),
  );
  const stream = decodableAudioStream(probe.streams);
  if (stream === null)
    throw new Error("The ramp source has no decodable audio.");
  const sound = probe.streams.filter((entry) => entry.codec_type === "audio")[
    stream
  ];
  const deep =
    (Number(sound?.bits_per_raw_sample) || sound?.bits_per_sample) === 24;
  // Chrome presents these containers from timestamp zero. Other inputs start at
  // their first stream.
  const times = probe.streams
    .filter(
      (entry) =>
        (entry.codec_type === "audio" || entry.codec_type === "video") &&
        entry.disposition?.attached_pic !== 1,
    )
    .map((entry) => Number.parseFloat(entry.start_time ?? ""))
    .filter(Number.isFinite);
  const first = times.length ? Math.min(...times) : 0;
  const latest = times.length ? Math.max(...times) - first : 0;
  const offset = /\b(mp4|webm)\b/.test(probe.format.format_name ?? "")
    ? Math.max(0, first)
    : 0;
  const soundStart = Number.parseFloat(sound?.start_time ?? "");
  const roundedAudioStartSeconds =
    probe.format.format_name?.includes("matroska") &&
    Number.isFinite(soundStart)
      ? await matroskaAudioStart(
          sound?.codec_name,
          stream,
          soundStart,
          (args) =>
            runFfprobe(source, [...localMediaInputOptions, ...args], signal),
        )
      : undefined;
  return async (
    outputPath: string,
    start: number,
    seconds: number,
    playbackRate = 1,
    keepDepth = false,
  ) => {
    const read = exactAudioRead(
      start - offset,
      Math.min(seconds * playbackRate, sourceEnd - start),
      {
        startSeconds: Math.max(0, first),
        latestStreamLeadSeconds: latest,
        audioCodec: sound?.codec_name,
        roundedAudioStartSeconds,
        misstatedByteRate: !!sound && misstatesPcmByteRate(sound),
      },
    );
    const time = (value: number) => String(Number(value.toFixed(6)));
    const filters = [
      read.filter,
      ...(sound?.channels === 1 ? ["pan=stereo|FL=FL+FC|FR=FR+FC"] : []),
      ...tempoFilters(playbackRate),
      "apad",
    ];
    const result = await runFfmpeg(
      [
        ...localMediaInputOptions,
        ...read.input,
        "-i",
        source,
        "-map",
        `0:a:${stream}`,
        "-vn",
        "-af",
        filters.join(","),
        "-ac",
        "2",
        "-ar",
        "48000",
        "-c:a",
        keepDepth && deep && seconds <= MAX_DEEP_SECONDS
          ? "pcm_s24le"
          : "pcm_s16le",
        "-t",
        time(seconds),
        "-y",
        outputPath,
      ],
      { signal, timeout },
    );
    signal?.throwIfAborted();
    return { ...result, outputPath };
  };
}

/**
 * Prepare a ramp run from a local source, as the media service does for the viewer and export,
 * long enough to cover `frames`.
 */
export async function prepareLocalRun(
  source: string,
  output: string,
  run: RampRun,
  frames: number,
  signal?: AbortSignal,
  timeout?: number,
  progress?: (fraction: number) => void,
) {
  return prepareRampRun(
    output,
    run,
    frames,
    await localDecoder(source, signal, timeout),
    signal,
    progress,
  );
}

/**
 * Stretch one element's own sound when the document gives it no run, such as a track a script
 * created: `duration` seconds from `start`, along `lane`.
 */
export async function prepareLocalRamp(
  source: string,
  output: string,
  start: number,
  duration: number,
  lane: Exclude<RateSpec, number>,
  signal?: AbortSignal,
  timeout?: number,
) {
  return prepareStretch(
    output,
    Math.round(duration * 48_000),
    (frame) => start + sourceTimeAt(lane, frame / 48_000),
    await localDecoder(source, signal, timeout),
    signal,
  );
}

/** Runs an export had to make itself, because the server did not hand them over. */
const madeRuns = new Map<string, Promise<string | null>>();

export type LocalRun = RunSlice & { file?: string; loop?: boolean };

/**
 * The export mixer's input for a piece is its samples of the run. The server prepares ramp
 * runs before the render and passes their files. Any other run is made once here.
 */
export async function sliceLocalRun(
  source: string,
  output: string,
  { run, from, to, frames, file, loop = false }: LocalRun,
  playbackRate?: RateSpec,
  signal?: AbortSignal,
  timeout?: number,
) {
  let path = file;
  if (!path) {
    const constant = typeof playbackRate === "number" ? playbackRate : null;
    const directory = join(dirname(output), ".ramp-runs");
    const key = `${directory}\0${source}\0${JSON.stringify(run)}\0${constant}\0${frames}\0${loop}`;
    let made = madeRuns.get(key);
    if (!made) {
      if (constant === null && !loop)
        console.warn(
          `Preparing ramp audio for ${basename(source)} during the export.`,
        );
      const target = join(directory, `${madeRuns.size}.wav`);
      made = mkdir(directory, { recursive: true })
        .then(async () => {
          if (constant === null && !loop)
            return prepareLocalRun(
              source,
              target,
              run,
              frames,
              signal,
              timeout,
            );
          const decode = await localDecoder(
            source,
            signal,
            timeout,
            run.sourceBounds && run.sourceBounds[1] / AUDIO_SAMPLE_RATE,
          );
          const start = run.zero / 1e6;
          const seconds = frames / AUDIO_SAMPLE_RATE;
          if (constant !== null && constant >= 1)
            return decode(target, start, seconds, constant, true);
          const loopEnd = loop
            ? Math.round(
                (await extractAudioMetadata(source, { signal }))
                  .durationSeconds * AUDIO_SAMPLE_RATE,
              )
            : undefined;
          if (loopEnd !== undefined && loopEnd <= 0) return;
          // The loop reader repeats the source cycle before applying speed, even as it changes.
          return prepareStretch(
            target,
            frames,
            constant === null
              ? (frame) => runSourceTime(run, frame)
              : (frame) => start + (frame / AUDIO_SAMPLE_RATE) * constant,
            (path, from, length) =>
              decode(path, from, length, 1, seconds <= MAX_DEEP_SECONDS),
            signal,
            { sourceBounds: run.sourceBounds, loopEnd },
          );
        })
        .then((result) => (result?.success ? target : null));
      madeRuns.set(key, made);
    }
    path = (await made) ?? undefined;
    if (!path) return null;
  }
  await sliceRun(path, output, from, to, { float: true });
  return { success: true, outputPath: output };
}

/**
 * The render's ramp audio: a piece's share of its run, or, for sound the document gives no run, its
 * own rate lane stretched. A read that fails falls back to the HyperFrames mixer's.
 */
export const readRampAudio: NonNullable<RenderHost["readRampAudio"]> = async ({
  srcPath,
  outputPath,
  mediaStart,
  duration,
  playbackRate,
  rampRun,
  signal,
  timeout,
}) => {
  if (rampRun) {
    const sliced = await sliceLocalRun(
      srcPath,
      outputPath,
      rampRun,
      playbackRate,
      signal,
      timeout,
    ).catch((error: unknown) => {
      if (signal?.aborted) throw error;
      console.warn("Could not read the ramp audio run:", error);
      return null;
    });
    return sliced !== null;
  }
  if (typeof playbackRate !== "object") return false;
  const prepared = await prepareLocalRamp(
    srcPath,
    outputPath,
    mediaStart,
    duration,
    playbackRate,
    signal,
    timeout,
  ).catch((error: unknown) => {
    if (signal?.aborted) throw error;
    return null;
  });
  return prepared?.success ?? false;
};
