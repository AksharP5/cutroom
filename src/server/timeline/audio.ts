import { loudness, silence } from "@hyperframes/core/audio-analysis";
import {
  MAX_AUTOMATION_POINTS,
  VOLUME_TARGET,
  parseAutomation,
  sampleAutomationLane,
} from "@hyperframes/core/audio-automation";
import {
  MAX_AUDIO_GAIN,
  MAX_AUDIO_GAIN_DB,
  audioDbToGain,
  audioGainToDb,
} from "@hyperframes/core/audio-gain";
import {
  DEFAULT_CARVE,
  analyseCarveBands,
  carveProfile,
} from "@hyperframes/core/audio-carve";
import { exactAudioRead, extractAudioMetadata } from "@hyperframes/engine";
import { z } from "zod";
import type { Project } from "../../shared/project";
import { HttpError } from "../../shared/errors";
import { localMediaPath } from "../../shared/media";
import { clipEnd, frameTime } from "../../shared/timeline/apply";
import { resolveClip } from "../../shared/timeline/clipTiming";
import {
  frames,
  positionAtSource,
  secondsOf,
  soundSource,
  sourceSeconds,
  subtract,
} from "../../shared/timeline/piece";
import { clipName } from "../../shared/timeline/labels";
import { volumePointGain, volumePoints } from "../../shared/timeline/mix";
import { MAX_BATCH_COMMANDS } from "../../shared/timeline/schema";
import type {
  Clip,
  CommandInput,
  Timeline,
} from "../../shared/timeline/schema";
import { localMediaInputOptions } from "../media/input";
import { pooled } from "../pooled";
import { projectPath } from "../projects/path";

/** Speech is found at this rate; a word needs no more to be told from a pause. */
const ANALYSIS_RATE = 16_000;
/** Seconds of sound the EBU R128 meter reads at once; it hears nothing in a shorter clip. */
const METER_WINDOW = 0.4;
/** Seconds of quiet, as the timeline plays it, that count as a pause in speech. */
const MIN_PAUSE = 0.3;

const clipId = z.string().min(1).max(200);
/** A whole dialogue track in one request, such as 438 voice clips. */
const MAX_CLIPS = 2_000;

export const DuckRequestSchema = z.object({
  bed: clipId.describe("The clip to duck, such as a music bed"),
  voices: z
    .array(clipId)
    .min(1)
    .max(MAX_CLIPS)
    .optional()
    .describe(
      "The voice clips to duck under. Omit to use every other clip with sound that plays over the bed and is not named like music or effects",
    ),
  depth: z
    .number()
    .min(-40)
    .max(-1)
    .default(-12)
    .describe("How far the bed comes down under the voice, in dB"),
  attack: z
    .number()
    .min(0)
    .max(2)
    .default(0.25)
    .describe("Seconds the bed takes to come down, ending as the voice starts"),
  release: z
    .number()
    .min(0)
    .max(5)
    .default(0.6)
    .describe("Seconds the bed takes to come back up after the voice stops"),
});
export type DuckRequest = z.infer<typeof DuckRequestSchema>;

export const CarveRequestSchema = DuckRequestSchema.pick({
  voices: true,
}).extend({
  bed: clipId.describe("The clip to carve, such as a music bed"),
  strength: z
    .number()
    .min(0)
    .max(1)
    .default(DEFAULT_CARVE.strength)
    .describe(
      "How hard to carve, 0 to 1: deeper cuts in more of the bands the voice speaks in",
    ),
});

export const LoudnessRequestSchema = z.object({
  clipIds: z.array(clipId).min(1).max(MAX_CLIPS),
  mode: z.literal("even").optional(),
  target: z
    .number()
    .min(-40)
    .max(-5)
    .default(-16)
    .describe("Integrated loudness to reach, in LUFS. Ignored in even mode"),
});

const ffmpeg = () => {
  const path = Bun.which("ffmpeg");
  if (!path)
    throw new HttpError(503, "FFmpeg is needed to measure audio. Install it.");
  return path;
};

/** The project file a clip plays, which must exist inside the project. */
async function sourceOf(
  project: Pick<Project, "path">,
  composition: string,
  clip: Clip,
) {
  const path = clip.src && localMediaPath(composition, clip.src);
  if (!path || clip.mediaStart === null)
    throw new HttpError(422, `${clipName(clip)} has no file in the project.`);
  return projectPath(project, path);
}

const probe = (path: string) =>
  extractAudioMetadata(path).catch((error: unknown) => {
    throw new HttpError(
      422,
      `FFmpeg could not read the audio: ${error instanceof Error ? error.message : error}`,
    );
  });

/**
 * What a clip's sound reads of its file, in source seconds: from the source the mixer reads at
 * the clip's first output sample to the source at its last, through a ramp as well.
 */
export function soundWindow(clip: Clip, fps: Timeline["fps"]) {
  const piece = resolveClip(clip, fps);
  const { start, end } = soundSource(piece);
  const from = sourceSeconds(start);
  return { piece, from, seconds: sourceSeconds(end) - from };
}

type SourceWindow = { from: number; seconds: number };

async function run(
  args: string[],
  output: "stdout" | "stderr",
  signal?: AbortSignal,
) {
  const child = Bun.spawn([ffmpeg(), ...args], {
    signal,
    stdout: output === "stdout" ? "pipe" : "ignore",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    output === "stdout"
      ? new Response(child.stdout).arrayBuffer()
      : Promise.resolve(new ArrayBuffer(0)),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0)
    throw new HttpError(
      422,
      `FFmpeg could not read the audio: ${stderr.trim().split("\n").at(-1) ?? code}`,
    );
  return { stdout, stderr };
}

/**
 * The source a clip's sound plays, mono at the analysis rate and at the source's own speed.
 * Paths and numbers are the only things FFmpeg is given.
 */
async function decode(path: string, sound: SourceWindow) {
  const read = exactAudioRead(sound.from, sound.seconds, await probe(path));
  const { stdout } = await run(
    [
      "-v",
      "error",
      ...localMediaInputOptions,
      ...read.input,
      "-i",
      path,
      "-vn",
      "-af",
      read.filter,
      "-ac",
      "1",
      "-ar",
      String(ANALYSIS_RATE),
      "-f",
      "f32le",
      "pipe:1",
    ],
    "stdout",
  );
  return new Float32Array(stdout);
}

/** Source seconds between two clips' sound that one read still spans: cheaper than another FFmpeg. */
const SHARED_READ_GAP = 30;

/**
 * What each clip's sound plays, decoded once per stretch of its file. A dialogue track cut into
 * hundreds of pieces is a few reads, not one FFmpeg per piece.
 */
async function decodeClips(
  project: Pick<Project, "path">,
  composition: string,
  clips: Clip[],
  fps: Timeline["fps"],
) {
  const pieces = await Promise.all(
    clips.map(async (clip, index) => ({
      index,
      path: await sourceOf(project, composition, clip),
      sound: soundWindow(clip, fps),
    })),
  );
  const reads: {
    path: string;
    from: number;
    to: number;
    pieces: typeof pieces;
  }[] = [];
  for (const piece of pieces.toSorted(
    (a, b) => a.path.localeCompare(b.path) || a.sound.from - b.sound.from,
  )) {
    const read = reads.at(-1);
    const end = piece.sound.from + piece.sound.seconds;
    if (
      read?.path === piece.path &&
      piece.sound.from - read.to <= SHARED_READ_GAP
    ) {
      read.to = Math.max(read.to, end);
      read.pieces.push(piece);
    } else
      reads.push({
        path: piece.path,
        from: piece.sound.from,
        to: end,
        pieces: [piece],
      });
  }
  const samples: Float32Array[] = [];
  await pooled(reads, async ({ path, from, to, pieces }) => {
    const all = await decode(path, { from, seconds: to - from });
    for (const { index, sound } of pieces) {
      const start = Math.round((sound.from - from) * ANALYSIS_RATE);
      samples[index] = all.subarray(
        start,
        start + Math.round(sound.seconds * ANALYSIS_RATE),
      );
    }
  });
  return pieces.map(({ sound }, index) => ({ sound, samples: samples[index] }));
}

/** Integrated loudness and true peak of a file, or of a clip played into the stereo mix. */
export async function measureLoudness(
  path: string,
  part?: { clip: Clip; fps: Timeline["fps"] },
  signal?: AbortSignal,
) {
  const sound = part && soundWindow(part.clip, part.fps);
  const read =
    sound && exactAudioRead(sound.from, sound.seconds, await probe(path));
  // Preview and export play mono clips at unity in both channels. Meter finished files as stored.
  const meter = part ? "ebur128=peak=true:dualmono=true" : "ebur128=peak=true";
  const repeat =
    sound &&
    sound.seconds < METER_WINDOW &&
    `aloop=loop=${Math.ceil(METER_WINDOW / sound.seconds)}:size=192000`;
  const { stderr } = await run(
    [
      "-hide_banner",
      "-nostats",
      ...localMediaInputOptions,
      ...(read?.input ?? []),
      "-i",
      path,
      "-vn",
      "-af",
      [read?.filter, repeat, meter].filter(Boolean).join(","),
      "-f",
      "null",
      "-",
    ],
    "stderr",
    signal,
  );
  const summary = stderr.slice(stderr.lastIndexOf("Summary:"));
  const integrated = Number(/I:\s+(-?[\d.]+|-inf) LUFS/.exec(summary)?.[1]);
  const peak = Number(/Peak:\s+(-?[\d.]+|-inf) dBFS/.exec(summary)?.[1]);
  return {
    lufs: Number.isFinite(integrated) ? integrated : null,
    truePeak: Number.isFinite(peak) ? peak : null,
  };
}

/** Clip gain that moves a clip measured at `lufs` with `gain` to `target`, held at +12 dB. */
export function normalizedGain(lufs: number, gain: number, target: number) {
  const wanted = audioDbToGain(target - lufs) * gain;
  return Math.min(MAX_AUDIO_GAIN, Math.round(wanted * 1e6) / 1e6);
}

/** Share FFmpeg startup across cuts, with a separate meter and gate per clip. */
async function measureLevels(
  project: Project,
  composition: string,
  fps: Timeline["fps"],
  clips: Clip[],
) {
  const batchSize = 12;
  const batches: Clip[][] = [];
  for (let i = 0; i < clips.length; i += batchSize)
    batches.push(clips.slice(i, i + batchSize));
  const results = await pooled(batches, async (batch) => {
    const inputs: string[] = [];
    const meters: string[] = [];
    const outputs: string[] = [];
    for (const [i, clip] of batch.entries()) {
      const path = await sourceOf(project, composition, clip);
      const file = await probe(path);
      const { from, seconds } = soundWindow(clip, fps);
      const read = exactAudioRead(from, seconds, file);
      inputs.push(...localMediaInputOptions, ...read.input, "-i", path);
      // ebur128's summary rounds peaks to tenths. Use the unrounded sample peak for the ceiling.
      meters.push(
        `[${i}:a:${file.audioStream}]${read.filter},ebur128@${i}=dualmono=true:framelog=verbose,astats@${i}=measure_perchannel=none:measure_overall=Peak_level[clip${i}]`,
      );
      outputs.push("-map", `[clip${i}]`);
    }
    // Separate output graphs can log over one another and drop a meter's clip ID in FFmpeg 7.
    const { stderr } = await run(
      [
        "-hide_banner",
        "-nostats",
        "-filter_complex_threads",
        "1",
        ...inputs,
        "-filter_complex",
        meters.join(";"),
        ...outputs,
        "-f",
        "null",
        "-",
      ],
      "stderr",
    );
    const decibels = (text: string | undefined) =>
      text === "-inf" ? -Infinity : Number(text);
    return batch.map((clip, i) => {
      const lufs = decibels(
        new RegExp(
          `ebur128@${i} .*Summary:\\s+Integrated loudness:\\s+I:\\s+(-?[\\d.]+|-inf)`,
        ).exec(stderr)?.[1],
      );
      const samplePeak = decibels(
        new RegExp(`astats@${i} .*Peak level dB: (-?[\\d.]+|-inf)`).exec(
          stderr,
        )?.[1],
      );
      if (Number.isNaN(lufs) || Number.isNaN(samplePeak))
        throw new HttpError(422, `Could not measure ${clipName(clip)}.`);
      const measured =
        frameTime(clip.duration, fps) >= METER_WINDOW && lufs > -70
          ? lufs
          : null;
      return { clip, measured, samplePeak };
    });
  });
  return results.flat();
}

function spread(levels: number[]) {
  const mean = levels.reduce((sum, level) => sum + level, 0) / levels.length;
  return Math.sqrt(
    levels.reduce((sum, level) => sum + (level - mean) ** 2, 0) / levels.length,
  );
}

function evenLevels(levels: Awaited<ReturnType<typeof measureLevels>>) {
  const audible = levels
    .flatMap(({ clip, measured }) =>
      measured === null ? [] : [{ clip, lufs: measured }],
    )
    .sort((a, b) => a.clip.start - b.clip.start);
  let halfway = audible.reduce((sum, { clip }) => sum + clip.duration, 0) / 2;
  const median = audible
    .toSorted((a, b) => a.lufs - b.lufs)
    .find(({ clip }) => (halfway -= clip.duration) <= 0);
  if (!median)
    throw new HttpError(
      422,
      "Select a clip with audible sound at least 0.4 seconds long on each track.",
    );
  const gains = levels.map(({ clip, measured }) => {
    let lufs = measured;
    if (lufs === null) {
      let nearest = Infinity;
      for (const other of audible) {
        if (other.clip.track !== clip.track) continue;
        const gap = Math.max(
          other.clip.start - clipEnd(clip),
          clip.start - clipEnd(other.clip),
        );
        if (gap < nearest) {
          nearest = gap;
          lufs = other.lufs;
        }
      }
      if (lufs === null)
        throw new HttpError(
          422,
          `Select a clip with audible sound at least 0.4 seconds long on the same track as ${clipName(clip)}.`,
        );
    }
    return Math.max(-6, Math.min(6, (median.lufs - lufs) / 2));
  });
  const peaks = levels
    .map(({ samplePeak }, i) => samplePeak + gains[i]!)
    .sort((a, b) => a - b);
  const trim = Math.max(
    -12,
    Math.min(12, -3 - peaks[Math.ceil(peaks.length * 0.95) - 1]!),
  );
  const clips = levels.map(({ clip, measured, samplePeak }, i) => {
    const gainDb = Math.min(
      MAX_AUDIO_GAIN_DB,
      gains[i]! + trim,
      -2 - samplePeak,
    );
    return {
      clipId: clip.id,
      measured,
      samplePeak: Number.isFinite(samplePeak) ? samplePeak : null,
      volume: audioDbToGain(gainDb),
      gainDb,
      reaches: measured === null ? null : measured + gainDb,
    };
  });
  return {
    label: "Even out levels",
    clips,
    commands: gainCommands(clips),
    spread: {
      before: spread(audible.map(({ lufs }) => lufs)),
      after: spread(
        clips.flatMap(({ reaches }) => (reaches === null ? [] : [reaches])),
      ),
    },
  };
}

function gainCommands(clips: { clipId: string; volume: number }[]) {
  return clips.map(({ clipId, volume }): CommandInput => ({
    type: "setClip",
    clipId,
    volume: volume === 1 ? null : volume,
  }));
}

/** Set the selected clip gains as one undo step. */
export async function loudnessPlan(
  project: Project,
  composition: string,
  timeline: Timeline,
  request: z.infer<typeof LoudnessRequestSchema>,
) {
  const clips = [...new Set(request.clipIds)].map((id) => {
    const clip = timeline.clips.find((each) => each.id === id);
    if (!clip) throw new HttpError(404, `No clip ${id}.`);
    if (!clip.hasAudio)
      throw new HttpError(422, `${clipName(clip)} has no sound to measure.`);
    return clip;
  });
  if (request.mode === "even") {
    if (clips.length > MAX_BATCH_COMMANDS)
      throw new HttpError(
        422,
        `Select at most ${MAX_BATCH_COMMANDS} clips to even out levels in one edit.`,
      );
    return evenLevels(
      await measureLevels(project, composition, timeline.fps, clips),
    );
  }
  const measured = await pooled(clips, async (clip) => {
    // Measured at the file's own level, so the clip's current gain does not matter.
    const { lufs, truePeak } = await measureLoudness(
      await sourceOf(project, composition, clip),
      { clip, fps: timeline.fps },
    );
    if (lufs === null)
      throw new HttpError(
        422,
        `${clipName(clip)} is too quiet to measure: it is silent under the meter's gate.`,
      );
    const volume = normalizedGain(lufs, 1, request.target);
    return {
      clipId: clip.id,
      measured: lufs,
      truePeak,
      volume,
      reaches:
        Math.round((lufs + audioGainToDb(volume)) * 10) / 10 === request.target
          ? request.target
          : Math.round((lufs + audioGainToDb(volume)) * 10) / 10,
    };
  });
  return {
    label: `Normalize loudness to ${request.target} LUFS`,
    commands: gainCommands(measured),
    clips: measured,
  };
}

/**
 * Times a voice speaks on the bed's clock: everything but pauses a third of a second or longer
 * as the timeline plays them. `samples` is the voice's source at its own speed, and `toBed`
 * places a source second, so a pause is measured after the speed is applied, through a ramp too.
 */
function speech(
  samples: Float32Array,
  slowest: number,
  toBed: (seconds: number) => number,
) {
  const signal = { sampleRate: ANALYSIS_RATE, channels: [samples] };
  const duration = samples.length / ANALYSIS_RATE;
  const level = loudness(signal).lufsIntegrated;
  if (level === null) return [];
  // A pause is well under the voice's own level, whatever level it was recorded at. The
  // shortest source a timeline pause can span is found first, then measured where it plays.
  const quiet = silence(signal, {
    thresholdDb: Math.max(-60, Math.min(-30, level - 20)),
    minMs: MIN_PAUSE * 1000 * slowest,
  }).filter((pause) => toBed(pause.end) - toBed(pause.start) >= MIN_PAUSE);
  const spans: Speech[] = [];
  let from = 0;
  for (const pause of quiet) {
    if (pause.start > from)
      spans.push({ start: toBed(from), end: toBed(pause.start) });
    from = pause.end;
  }
  if (from < duration) spans.push({ start: toBed(from), end: toBed(duration) });
  return spans;
}

type Speech = { start: number; end: number };

/** Speech with every pause shorter than `pause` seconds closed. */
function joinSpeech(spans: readonly Speech[], pause: number) {
  const joined: Speech[] = [];
  for (const span of [...spans].sort((a, b) => a.start - b.start)) {
    const last = joined.at(-1);
    if (last && span.start - last.end < pause)
      last.end = Math.max(last.end, span.end);
    else joined.push({ ...span });
  }
  return joined;
}

/**
 * Volume points that bring the bed down by `depth` while any voice speaks: down over `attack`
 * before speech, up over `release` after it. Pauses too short to come back up in stay down.
 * The duck multiplies the bed's own envelope, so its points and fades keep shaping it.
 */
export function duckPoints(
  bed: Clip,
  fps: Timeline["fps"],
  spans: readonly Speech[],
  { depth, attack, release }: Pick<DuckRequest, "depth" | "attack" | "release">,
) {
  const length = frameTime(bed.duration, fps);
  const merged = joinSpeech(spans, attack + release);
  if (!merged.length) return volumePoints(bed.automation, fps) ?? [];
  const floor = audioDbToGain(depth);
  const duck = (time: number) =>
    merged.reduce((level, { start, end }) => {
      if (time >= start && time <= end) return Math.min(level, floor);
      const ramp =
        time < start
          ? attack > 0 && start - time < attack
            ? (start - time) / attack
            : 1
          : release > 0 && time - end < release
            ? (time - end) / release
            : 1;
      return Math.min(level, floor + (1 - floor) * ramp);
    }, 1);
  const lane = bed.automation
    ? parseAutomation(bed.automation).lanes.find(
        (each) => each.target === VOLUME_TARGET,
      )
    : undefined;
  const own = (time: number) => (lane ? sampleAutomationLane(lane, time) : 1);
  const times = [
    ...new Set([
      ...merged.flatMap(({ start, end }) => [
        start - attack,
        start,
        end,
        end + release,
      ]),
      ...(lane?.points.map((point) => point.t) ?? []),
    ]),
  ]
    .filter((time) => time >= 0 && time <= length)
    .sort((a, b) => a - b);
  // A bed that starts mid-ramp needs its level at its first frame.
  const edges = [0, ...times, length].filter(
    (time, index, all) => all.indexOf(time) === index,
  );
  // Times a rounding error apart land on one frame, which holds one point: the quieter.
  const points: { frame: number; gain: number }[] = [];
  for (const time of edges) {
    const frame = Math.round(((time * fps.num) / fps.den) * 1e3) / 1e3;
    const gain = volumePointGain(own(time) * duck(time));
    const last = points.at(-1);
    if (last?.frame === frame) last.gain = Math.min(last.gain, gain);
    else points.push({ frame, gain });
  }
  // Neighbours at one level make a run; only its ends are needed.
  return points.filter(
    (point, index) =>
      index === 0 ||
      index === points.length - 1 ||
      point.gain !== points[index - 1]!.gain ||
      point.gain !== points[index + 1]!.gain,
  );
}

/**
 * A duck in at most `limit` points, as a long talk has more pauses than a clip has points. The
 * bed stays down through the shortest pauses until the rest fit; `held` is the longest of those.
 */
export function duckWithin(
  bed: Clip,
  fps: Timeline["fps"],
  spans: readonly Speech[],
  request: Pick<DuckRequest, "depth" | "attack" | "release">,
  limit: number,
) {
  let phrases = joinSpeech(spans, request.attack + request.release);
  let volume = duckPoints(bed, fps, phrases, request);
  let held = 0;
  while (volume.length > limit && phrases.length > 1) {
    const pauses = phrases
      .slice(1)
      .map(({ start }, index) => start - phrases[index]!.end)
      .sort((a, b) => a - b);
    // A pause the bed comes back up in takes four points.
    const excess = Math.ceil((volume.length - limit) / 4);
    held = pauses[Math.min(excess, pauses.length) - 1]!;
    phrases = joinSpeech(phrases, held + 1e-6);
    volume = duckPoints(bed, fps, phrases, request);
  }
  return { volume, held };
}

/** The voices a bed is ducked under: those named, or every other clip with sound over it that is not a bed. */
function voicesFor(
  timeline: Timeline,
  bed: Clip,
  request: Pick<DuckRequest, "voices">,
) {
  const overlaps = (clip: Clip) =>
    clip.start < bed.start + bed.duration &&
    bed.start < clip.start + clip.duration;
  if (request.voices)
    return request.voices.map((id) => {
      const clip = timeline.clips.find((each) => each.id === id);
      if (!clip) throw new HttpError(404, `No clip ${id}.`);
      if (clip.id === bed.id)
        throw new HttpError(422, "A clip cannot make room for itself.");
      if (!clip.hasAudio)
        throw new HttpError(422, `${clipName(clip)} has no sound.`);
      return clip;
    });
  return timeline.clips.filter(
    (clip) =>
      clip.id !== bed.id &&
      clip.hasAudio &&
      clip.enabled &&
      clip.track !== bed.track &&
      overlaps(clip) &&
      !/music|bgm|bed|score|song|sfx|whoosh|ambien/i.test(
        `${clip.id} ${clip.label ?? ""} ${clip.src ?? ""}`,
      ),
  );
}

/** Volume points that duck a bed under its voices, measured from what they play. */
export async function duckPlan(
  project: Pick<Project, "path">,
  composition: string,
  timeline: Timeline,
  request: DuckRequest,
) {
  const bed = timeline.clips.find((clip) => clip.id === request.bed);
  if (!bed) throw new HttpError(404, `No clip ${request.bed}.`);
  if (!bed.hasAudio)
    throw new HttpError(422, `${clipName(bed)} has no sound to duck.`);
  const voices = voicesFor(timeline, bed, request);
  if (!voices.length)
    throw new HttpError(422, `No voice plays over ${clipName(bed)}.`);
  const { fps } = timeline;
  const decoded = await decodeClips(project, composition, voices, fps);
  const spans = decoded.flatMap(({ sound, samples }) => {
    const { curve } = sound.piece;
    const slowest =
      typeof curve === "object"
        ? Math.min(...curve.points.map(({ v }) => v))
        : Number(curve);
    // On the bed's clock: where the voice's source plays, back through its source map.
    return speech(samples, slowest, (seconds) =>
      secondsOf(
        subtract(
          positionAtSource(sound.piece, sound.from + seconds),
          frames(bed.start, fps),
        ),
      ),
    );
  });
  const { volume, held } = duckWithin(
    bed,
    fps,
    spans,
    request,
    MAX_AUTOMATION_POINTS,
  );
  if (volume.length > MAX_AUTOMATION_POINTS)
    throw new HttpError(
      422,
      `The duck needs ${volume.length} points, more than HyperFrames' ${MAX_AUTOMATION_POINTS}. Duck a shorter bed.`,
    );
  return {
    label: `Duck ${clipName(bed)} under the voice`,
    commands: [
      { type: "setClip", clipId: bed.id, automation: { volume } },
    ] satisfies CommandInput[],
    voices: voices.map((voice) => voice.id),
    speech: spans.length,
    ...(held > 0 && {
      notice: `${clipName(bed)} stays down through pauses up to ${held.toFixed(1)} s. A clip holds ${MAX_AUTOMATION_POINTS} volume points.`,
    }),
  };
}

/**
 * Peaking cuts that make room in a bed for its voices, measured from what they play. The bands
 * hold however the voices move, so the carve rides the bed's effects and never goes stale.
 */
export async function carvePlan(
  project: Pick<Project, "path">,
  composition: string,
  timeline: Timeline,
  request: z.infer<typeof CarveRequestSchema>,
) {
  const bed = timeline.clips.find((clip) => clip.id === request.bed);
  if (!bed) throw new HttpError(404, `No clip ${request.bed}.`);
  if (!bed.hasAudio)
    throw new HttpError(422, `${clipName(bed)} has no sound to carve.`);
  const voices = voicesFor(timeline, bed, request);
  if (!voices.length)
    throw new HttpError(422, `No voice plays over ${clipName(bed)}.`);
  const decoded = await decodeClips(project, composition, voices, timeline.fps);
  // Static bands answer to the voices' average spectrum, so where each one plays does not matter.
  const voice = new Float32Array(
    decoded.reduce((length, { samples }) => length + samples.length, 0),
  );
  let at = 0;
  for (const { samples } of decoded) {
    voice.set(samples, at);
    at += samples.length;
  }
  const bands = analyseCarveBands(
    voice,
    ANALYSIS_RATE,
    carveProfile(request.strength),
  );
  if (!bands.length)
    throw new HttpError(422, `The voice over ${clipName(bed)} is silent.`);
  // A bus HyperFrames resolves when it analyses, so a voice added to it later is carved for too.
  const [group, ...others] = new Set(
    voices.map((voice) => voice.authoredAudioGroupId),
  );
  return {
    label: `Carve ${clipName(bed)} under the voice`,
    commands: [
      {
        type: "setClip",
        clipId: bed.id,
        carve: {
          sources:
            group && !others.length ? [group] : voices.map((voice) => voice.id),
          strength: request.strength,
          bands,
        },
      },
    ] satisfies CommandInput[],
    voices: voices.map((voice) => voice.id),
    bands,
  };
}
