import { copyFile, stat } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { MAX_FX_TAIL_SECONDS } from "@hyperframes/core/audio-fx-tail";
import {
  enabledAudioFxNodes,
  getAudioFxDef,
  parseAudioFxChain,
} from "@hyperframes/core/audio-fx";
import type { HfAudioFxChain } from "@hyperframes/core/audio-fx";
import {
  concatListInputArgs,
  DEFAULT_CONFIG,
  encodeAac,
  runFfmpeg,
  windowPrerollSeconds,
  writeVideoConcatList,
} from "@hyperframes/engine";
import type { AudioElement } from "@hyperframes/engine";
import { renderHost } from "@hyperframes/engine/render-host";
import { AAC_ENCODER } from "@hyperframes/parsers/ff-binaries";
import type {
  AudioProgress,
  RenderProgress,
} from "@hyperframes/engine/render-host";
import type { ExportOptions } from "../../shared/export.ts";
import type { Fps } from "../../shared/timeline/schema.ts";
import { AUDIO_SAMPLE_RATE, audioFrameSample } from "./audioClock.ts";

type Frames = NonNullable<ExportOptions["range"]>;

export function rangeAudioProgress(
  start: number,
  end: number,
  report: (job: RenderProgress) => void,
): AudioProgress {
  return (step, done, total) => {
    if (!total) return;
    const [from, to, currentStage] =
      step === "prepare"
        ? [0, 0.6, `Preparing audio (${done}/${total} clips)`]
        : step === "mix"
          ? [0.6, 0.95, "Mixing audio"]
          : [0.95, 1, "Checking audio levels"];
    report({
      currentStage,
      progress: start + (end - start) * (from + ((to - from) * done) / total),
      stageProgress: { code: "process_audio", done, total },
    });
  };
}

/** Mixed on each side of the range, so the delivery true-peak limiter (3 ms
 * look-ahead, 80 ms release) sees the same neighbourhood as in the full mix. */
const CONTEXT_SAMPLES = AUDIO_SAMPLE_RATE;
/** The pre-roll HyperFrames gives each window of a long effect render. */
const BUS_PREROLL_SECONDS = { floor: 10, cap: 300 };

type RangeMix = {
  startSample: number;
  sampleCount: number;
  audios: AudioElement[];
};

/**
 * The part of the composition's mix that a range export plays.
 *
 * Clips heard within a second of the range are kept whole and moved earlier by
 * the same whole number of seconds. The mixer prepares each clip from its own
 * start (source offset, loop, rate, fades, gain automation and FX all read clip
 * time), places it at its start sample, trimming what falls before the window,
 * and sums tracks in authored order. Every other clip is silence at these
 * samples. A master or group bus effect starts early enough for its state to
 * match the full mix's, so the window holds the full mix's samples. Group
 * automation and bus modulation run on the whole composition's clock; those
 * mix in full.
 */
export function rangeMix(input: {
  audios: AudioElement[];
  masterFxChain?: string;
  durationSamples: number;
  startSample: number;
  endSample: number;
}): RangeMix {
  const full = {
    startSample: 0,
    sampleCount: input.durationSamples,
    audios: input.audios,
  };
  if (input.audios.some((audio) => audio.groupAutomation)) return full;
  const busChains = [
    ...new Set(input.audios.map((audio) => audio.groupFxChain)),
  ].map((chain) =>
    chain === undefined ? undefined : parseAudioFxChain(chain),
  );
  const masterChain =
    input.masterFxChain === undefined
      ? undefined
      : parseAudioFxChain(input.masterFxChain);
  // These graph nodes take their phase from the time since the file started.
  const phased = new Set([
    "chorus-lfo",
    "allpass-phaser",
    "worklet-bitcrush",
    "worklet-pitchshift",
  ]);
  if (
    [masterChain, ...busChains].some(
      (chain) =>
        chain &&
        enabledAudioFxNodes(chain).some((node) =>
          phased.has(getAudioFxDef(node.type)?.web ?? ""),
        ),
    )
  )
    return full;
  const prerollOf = (chain: HfAudioFxChain | undefined) =>
    chain === undefined
      ? 0
      : windowPrerollSeconds(
          chain,
          BUS_PREROLL_SECONDS.floor,
          BUS_PREROLL_SECONDS.cap,
        ).seconds;
  // A group bus feeds Main, so their warm-ups add up along that path.
  const preroll =
    prerollOf(masterChain) + Math.max(0, ...busChains.map(prerollOf));
  const from =
    input.startSample -
    CONTEXT_SAMPLES -
    Math.round(preroll * AUDIO_SAMPLE_RATE);
  const to = Math.min(input.durationSamples, input.endSample + CONTEXT_SAMPLES);
  const startOf = (audio: AudioElement) =>
    audio.samples?.start ?? audio.start * AUDIO_SAMPLE_RATE;
  // An unknown end is read from the file during the mix, so those clips count.
  const heard = input.audios.filter((audio) => {
    const start = startOf(audio);
    const end = audio.samples?.end ?? audio.end * AUDIO_SAMPLE_RATE;
    const tail = audio.fxChain ? MAX_FX_TAIL_SECONDS * AUDIO_SAMPLE_RATE : 0;
    return start < to && (end <= start || end + tail > from);
  });
  // Browser-only or unbounded tracks still use the producer's millisecond
  // placement, which cannot start before the window. Keep its rounding stable
  // when shifting by whole seconds.
  const placed = (seconds: number) => Math.round(seconds * 1000);
  let shift = Math.max(
    0,
    Math.floor(
      Math.min(from, ...heard.filter((audio) => !audio.samples).map(startOf)) /
        AUDIO_SAMPLE_RATE,
    ),
  );
  while (
    shift > 0 &&
    heard.some(
      (audio) =>
        !audio.samples &&
        placed(audio.start - shift) !== placed(audio.start) - shift * 1000,
    )
  )
    shift -= 1;
  const startSample = shift * AUDIO_SAMPLE_RATE;
  return {
    startSample,
    sampleCount: to - startSample,
    audios: heard.map((audio) => ({
      ...audio,
      start: audio.start - shift,
      end: audio.end - shift,
      ...(audio.samples && {
        samples: {
          start: audio.samples.start - startSample,
          end: audio.samples.end - startSample,
        },
      }),
      ...(audio.volumeKeyframes && {
        volumeKeyframes: audio.volumeKeyframes.map((keyframe) => ({
          ...keyframe,
          time: keyframe.time - shift,
        })),
      }),
    })),
  };
}

let planned: { startSample: number; soundPath?: string } | undefined;

/** Runs the planner's audio stage over the range's mix and encodes the range's
 * sound for `alignRangeAudio` to join with the picture. */
export async function mixRangeAudio<
  Result extends { audioOutputPath: string; deliverySourcePath?: string },
>(
  plan: {
    composition: { audios: AudioElement[]; masterFxChain?: string };
    totalFrames: number;
    workDir: string;
    abortSignal?: AbortSignal;
  },
  range: { fps: Fps; frames: Frames },
  run: (stage: {
    totalFrames: number;
    fps: Fps;
    audios: AudioElement[];
    keepDeliverySource: true;
    loudnessWindow: { start: number; end: number };
  }) => Promise<Result>,
  container: "m4a" | "webm" = "m4a",
) {
  const mix = rangeMix({
    audios: plan.composition.audios,
    masterFxChain: plan.composition.masterFxChain,
    durationSamples: audioFrameSample(plan.totalFrames, range.fps),
    startSample: audioFrameSample(range.frames.start, range.fps),
    endSample: audioFrameSample(range.frames.end, range.fps),
  });
  const second = (frame: number) =>
    (audioFrameSample(frame, range.fps) - mix.startSample) / AUDIO_SAMPLE_RATE;
  // The audio stage reads fps only to turn totalFrames into seconds.
  const result = await run({
    totalFrames: mix.sampleCount,
    fps: { num: AUDIO_SAMPLE_RATE, den: 1 },
    audios: mix.audios,
    keepDeliverySource: true,
    loudnessWindow: {
      start: second(range.frames.start),
      end: second(range.frames.end),
    },
  });
  const silent = !mix.audios.length && plan.composition.audios.length > 0;
  // The audio stage's folder can go before the stitch. The export's own work folder, two levels
  // up, lasts until the file is written.
  let soundPath: string | undefined;
  if (result.deliverySourcePath || silent) {
    soundPath = join(
      dirname(dirname(plan.workDir)),
      `cutroom-range-sound.${container}`,
    );
    const whole =
      audioFrameSample(range.frames.start, range.fps) === mix.startSample &&
      audioFrameSample(range.frames.end, range.fps) ===
        mix.startSample + mix.sampleCount;
    // The stage's own AAC holds exactly these samples, and is the file whose peaks it checked.
    if (whole && result.deliverySourcePath && !isWebm(soundPath))
      await copyFile(result.audioOutputPath, soundPath);
    else
      await encodeRangeSound({
        ...range,
        source: result.deliverySourcePath,
        startSample: mix.startSample,
        outputPath: soundPath,
        signal: plan.abortSignal,
      });
  }
  planned = { startSample: mix.startSample, soundPath };
  return result;
}

/** WebM carries Opus, as HyperFrames' own WebM exports do. MP4 and MOV carry AAC. */
const isWebm = (path: string) => path.toLowerCase().endsWith(".webm");
// An edit list uses the movie clock, which defaults to milliseconds.
const movieClock = ["-movie_timescale", String(AUDIO_SAMPLE_RATE)];

/** Trims the range from the mix at sample precision and encodes it, with no picture beside it. */
async function encodeRangeSound(input: {
  /** Absent when no clip is heard in the range, though the full mix has audio there. */
  source: string | undefined;
  startSample: number;
  outputPath: string;
  fps: Fps;
  frames: Frames;
  signal?: AbortSignal;
}) {
  const sample = (frame: number) =>
    audioFrameSample(frame, input.fps) - input.startSample;
  const first = sample(input.frames.start);
  const end = sample(input.frames.end);
  // A shared time limit can cut a sample when the two absolute edges round in opposite
  // directions.
  const trim = `atrim=start_sample=${first}:end_sample=${end},asetpts=PTS-STARTPTS,apad=whole_len=${end - first}`;
  const webm = isWebm(input.outputPath);
  const result =
    input.source && !webm
      ? await encodeAac(
          input.source,
          input.outputPath,
          (end - first) / AUDIO_SAMPLE_RATE,
          {
            filter: trim,
            signal: input.signal,
            timeout: DEFAULT_CONFIG.ffmpegProcessTimeout,
          },
        )
      : await runFfmpeg(
          [
            ...(input.source
              ? ["-i", input.source]
              : [
                  ...["-f", "lavfi"],
                  ...["-i", `anullsrc=r=${AUDIO_SAMPLE_RATE}:cl=stereo`],
                ]),
            ...["-map", "0:a:0"],
            ...(webm
              ? ["-c:a", "libopus", "-b:a", "128k"]
              : [
                  ...["-c:a", ...AAC_ENCODER],
                  ...["-b:a", renderHost().aacBitrate ?? "192k", ...movieClock],
                ]),
            ...["-af", trim, "-y", input.outputPath],
          ],
          { signal: input.signal },
        );
  if (!result.success)
    throw new Error(`Encoding the range's audio failed: ${result.stderr}`);
}

/**
 * Puts the index at the front of a finished MP4 or MOV, so it plays before it has all arrived.
 * FFmpeg's `faststart` moves the whole file to make room afterwards, writing it twice. A large file
 * leaves the room first instead: the most each picture and AAC packet can take in the index.
 */
async function indexFirst(
  paths: readonly string[],
  frames: number,
  seconds: number,
) {
  let bytes = 0;
  for (const path of paths) bytes += (await stat(path)).size;
  const room =
    65_536 + 48 * (frames + Math.ceil((seconds * AUDIO_SAMPLE_RATE) / 1024));
  return room < bytes / 100
    ? ["-moov_size", String(room)]
    : ["-movflags", "+faststart"];
}

/**
 * Joins the encoded video, whole or in parts to play in order, with the range's sound. AAC packets can own samples on either side of
 * the range's edges, so the sound is encoded from the mix's PCM, once: beside the picture when the
 * mix ran here, or now from the plan's AAC mix.
 */
export async function alignRangeAudio(input: {
  videoPath: string | string[];
  /** The plan's AAC mix, read only when its PCM source went stale. */
  audioPath: string | null;
  outputPath: string;
  fps: Fps;
  frames: Frames;
  signal?: AbortSignal;
}) {
  input.signal?.throwIfAborted();
  const parts = [input.videoPath].flat();
  const [first] = parts;
  if (!first) throw new Error("There is no encoded picture to join.");
  let soundPath = planned?.soundPath;
  if (!soundPath && input.audioPath) {
    soundPath = `${first}.sound${extname(input.outputPath)}`;
    await encodeRangeSound({
      ...input,
      source: input.audioPath,
      startSample: planned?.startSample ?? 0,
      outputPath: soundPath,
    });
  }
  // FFmpeg labels the joined parts "left" or "center", by what drew each, though all keep the
  // footage's own chroma samples.
  const relabel = input.outputPath.toLowerCase().endsWith(".mp4")
    ? ["-bsf:v", "h264_metadata=chroma_sample_loc_type=0"]
    : [];
  if (parts.length === 1 && !soundPath && !relabel.length) {
    await copyFile(first, input.outputPath);
    return;
  }
  const picture =
    parts.length === 1
      ? ["-i", first]
      : concatListInputArgs(writeVideoConcatList(dirname(first), parts));
  const frames = input.frames.end - input.frames.start;
  const result = await runFfmpeg(
    [
      ...[...picture, ...(soundPath ? ["-i", soundPath] : [])],
      ...["-map", "0:v:0", ...(soundPath ? ["-map", "1:a:0"] : [])],
      ...["-c", "copy", ...relabel],
      ...(isWebm(input.outputPath)
        ? []
        : [
            ...(soundPath ? movieClock : []),
            ...(await indexFirst(
              parts,
              frames,
              (frames * input.fps.den) / input.fps.num,
            )),
          ]),
      "-y",
      input.outputPath,
    ],
    { signal: input.signal },
  );
  if (!result.success)
    throw new Error(`Joining the picture and sound failed: ${result.stderr}`);
}
