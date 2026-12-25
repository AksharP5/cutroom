import { copyFile, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { MAX_FX_TAIL_SECONDS } from "@hyperframes/core/audio-fx-tail";
import {
  enabledAudioFxNodes,
  getAudioFxDef,
  parseAudioFxChain,
} from "@hyperframes/core/audio-fx";
import type { HfAudioFxChain } from "@hyperframes/core/audio-fx";
import { runFfmpeg, windowPrerollSeconds } from "@hyperframes/engine";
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

let planned:
  { startSample: number; pcmPath?: string; silent: boolean } | undefined;

/** Runs the planner's audio stage over the range's mix and keeps its PCM for
 * `alignRangeAudio`. */
export async function mixRangeAudio<
  Result extends { deliverySourcePath?: string },
>(
  plan: {
    composition: { audios: AudioElement[]; masterFxChain?: string };
    totalFrames: number;
    workDir: string;
  },
  range: { fps: Fps; frames: Frames },
  run: (stage: {
    totalFrames: number;
    fps: Fps;
    audios: AudioElement[];
    keepDeliverySource: true;
    loudnessWindow: { start: number; end: number };
  }) => Promise<Result>,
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
  // The planner removes its work folder before the stitch. renderSpan's own
  // work folder, two levels up, lasts until the export is written.
  let pcmPath: string | undefined;
  if (result.deliverySourcePath) {
    pcmPath = join(dirname(dirname(plan.workDir)), "cutroom-range-audio.wav");
    await rename(result.deliverySourcePath, pcmPath);
  }
  planned = {
    startSample: mix.startSample,
    pcmPath,
    silent: mix.audios.length === 0 && plan.composition.audios.length > 0,
  };
  return result;
}

/** AAC packet ownership can omit part of either boundary. Trim the range from
 * the mix's PCM at sample precision, encode it once, and copy the already
 * encoded video. */
export async function alignRangeAudio(input: {
  videoPath: string;
  /** The plan's AAC mix, read only when its PCM source went stale. */
  audioPath: string | null;
  outputPath: string;
  fps: Fps;
  frames: Frames;
  signal?: AbortSignal;
}) {
  input.signal?.throwIfAborted();
  const source = planned?.pcmPath ?? input.audioPath;
  // FFmpeg labels the joined parts "left" or "center", by what drew each, though all keep the
  // footage's own chroma samples.
  const relabel = input.outputPath.toLowerCase().endsWith(".mp4")
    ? ["-bsf:v", "h264_metadata=chroma_sample_loc_type=0"]
    : [];
  if (!source && !planned?.silent) {
    if (!relabel.length) {
      await copyFile(input.videoPath, input.outputPath);
      return;
    }
    const result = await runFfmpeg(
      [
        ...["-i", input.videoPath, "-map", "0:v:0", "-c", "copy", ...relabel],
        ...["-movflags", "+faststart", "-y", input.outputPath],
      ],
      { signal: input.signal },
    );
    if (!result.success)
      throw new Error(`Labelling the video failed: ${result.stderr}`);
    return;
  }
  const sample = (frame: number) =>
    audioFrameSample(frame, input.fps) - (planned?.startSample ?? 0);
  const webm = input.outputPath.toLowerCase().endsWith(".webm");
  const first = sample(input.frames.start);
  const end = sample(input.frames.end);
  const result = await runFfmpeg(
    [
      "-i",
      input.videoPath,
      // No clip is heard in the range, though the full mix has audio there.
      ...(source
        ? ["-i", source]
        : ["-f", "lavfi", "-i", `anullsrc=r=${AUDIO_SAMPLE_RATE}:cl=stereo`]),
      "-map",
      "0:v:0",
      "-map",
      "1:a:0",
      "-c:v",
      "copy",
      ...relabel,
      // WebM carries Opus, as HyperFrames' own WebM exports do; MP4 and MOV carry AAC.
      ...(webm
        ? ["-c:a", "libopus", "-b:a", "128k"]
        : [
            "-c:a",
            ...AAC_ENCODER,
            "-b:a",
            renderHost().aacBitrate ?? "192k",
            // The edit list uses the movie clock, which defaults to milliseconds.
            "-movie_timescale",
            String(AUDIO_SAMPLE_RATE),
            "-movflags",
            "+faststart",
          ]),
      // The video already contains the selected frames. A shared time limit
      // can cut a sample when the two absolute edges round in opposite directions.
      "-af",
      `atrim=start_sample=${first}:end_sample=${end},asetpts=PTS-STARTPTS,apad=whole_len=${end - first}`,
      "-y",
      input.outputPath,
    ],
    { signal: input.signal },
  );
  if (!result.success)
    throw new Error(`Range audio alignment failed: ${result.stderr}`);
}
