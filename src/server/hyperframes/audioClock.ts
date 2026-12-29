import {
  AUDIO_SAMPLE_RATE,
  attrMicros,
  frames,
  micros,
  resolvePiece,
  sampleOf,
  secondsOf,
  sourceSampleOffset,
  stretchGroup,
  subtract,
} from "../../shared/timeline/piece.ts";
import { mixFromHead } from "../../shared/timeline/mix.ts";
import type { AudioElement } from "@hyperframes/engine";
import { placedMedia } from "../../shared/timeline/placedMedia.ts";
import {
  documentRampRuns,
  MAX_WAV_FRAMES,
  runId,
} from "../../shared/timeline/rampRuns.ts";
import type { RampRun } from "../../shared/timeline/rampRuns.ts";
import type { Fps } from "../../shared/timeline/schema.ts";
import type { LocalRun } from "./rampSource.ts";

export { AUDIO_SAMPLE_RATE };
export const audioFrameSample = (frame: number, fps: Fps) =>
  Number(sampleOf(frames(frame, fps)));

const audioKey = (audio: AudioElement) =>
  audio.type === "video"
    ? `video:${audio.id.replace(/-audio$/, "")}`
    : `audio:${audio.id}`;

// Compare before sample rounding. The source map can move an imported In by a microsecond,
// and the two stored In points can each round by half a microsecond.
const CUT_ROUNDING = 2e-6;

/**
 * Pieces of one recording that a razor cut at a constant speed share one stretch. Stretched
 * apart, they click or drop out where they meet. A piece joins the one before it when it starts
 * on the sample that one ended on and its source carries straight on.
 *
 * A slowed piece uses the ramp stretcher even on its own: FFmpeg's tempo filter plays slowed
 * sound ahead of its picture, by an amount that depends on the sound.
 */
function shareStretches(
  audios: AudioElement[],
  placed: ReturnType<typeof placedMedia>["placed"],
): AudioElement[] {
  type Sped = AudioElement & {
    playbackRate: number;
    samples: { start: number; end: number };
  };
  const pieces = audios
    .filter(
      (audio): audio is Sped =>
        typeof audio.playbackRate === "number" &&
        audio.playbackRate !== 1 &&
        (!audio.loop || audio.playbackRate < 1) &&
        !audio.rampRun &&
        audio.samples !== undefined,
    )
    .sort((a, b) => a.samples.start - b.samples.start);
  const groups: { first: Sped; lane: string; end: number; members: Sped[] }[] =
    [];
  for (const piece of pieces) {
    const { start, end } = piece.samples;
    const item = placed.get(audioKey(piece));
    const lane = item?.kind === "media" ? stretchGroup(item) : audioKey(piece);
    const group =
      !piece.loop &&
      groups.find(
        ({ first, end: joint, lane: other }) =>
          !first.loop &&
          joint === start &&
          lane === other &&
          first.src === piece.src &&
          first.playbackRate === piece.playbackRate &&
          end - first.samples.start <= MAX_WAV_FRAMES &&
          Math.abs(
            first.mediaStart +
              (piece.start - first.start) * first.playbackRate -
              piece.mediaStart,
          ) <= CUT_ROUNDING,
      );
    if (group) {
      group.members.push(piece);
      group.end = end;
    } else groups.push({ first: piece, end, lane, members: [piece] });
  }
  const shared = new Map<AudioElement, LocalRun>();
  for (const { first, end, members } of groups) {
    // Apply the speed before rounding. A fractional frame can add several discarded
    // samples to a fast clip when the mixer derives its read from the output length.
    const frames = end - first.samples.start;
    const duration = members.at(-1)!.end - first.start;
    const sourceStart = first.mediaStart * AUDIO_SAMPLE_RATE;
    const sourceEnd = Math.round(
      sourceStart + duration * first.playbackRate * AUDIO_SAMPLE_RATE,
    );
    if (
      first.playbackRate >= 1 &&
      members.length === 1 &&
      Math.round(sourceStart + frames * first.playbackRate) <= sourceEnd
    )
      continue;
    const run: RampRun = {
      points: [],
      zero: Math.round(first.mediaStart * 1e6),
      phase: ["0", "1"],
      first: 0,
      sourceBounds: [Math.round(sourceStart), sourceEnd],
    };
    for (const member of members)
      shared.set(member, {
        run,
        ...(first.loop && { loop: true }),
        from: member.samples.start - first.samples.start,
        to: member.samples.end - first.samples.start,
        frames,
      });
  }
  return audios.map((audio) => {
    const rampRun = shared.get(audio);
    return rampRun ? { ...audio, rampRun } : audio;
  });
}

/** Put existing producer audio tracks on their authored sample clocks. */
export function sampleGridAudio(
  audios: AudioElement[],
  html: string,
  subCompositions: ReadonlyMap<string, string> = new Map(),
  beforeProbe?: AudioElement[],
  runFiles: Readonly<Record<string, string>> = {},
): AudioElement[] {
  if (!audios.length) return audios;
  const placement = placedMedia(html, subCompositions);
  const { fps, placed, knownWindows } = placement;
  const runs: ReturnType<typeof documentRampRuns> = audios.some(
    ({ playbackRate }) => typeof playbackRate === "object",
  )
    ? documentRampRuns({ ...placement, includeRampLoops: true })
    : new Map();
  const staticAudio =
    beforeProbe &&
    new Map(beforeProbe.map((audio) => [audioKey(audio), audio]));
  const placedAudios = audios.flatMap((audio) => {
    const key = audioKey(audio);
    const original = staticAudio?.get(key);
    // Script-created tracks and unknown lengths still use the producer's measurements.
    if (staticAudio && !original) return [audio];
    const item = placed.get(key);
    if (item?.kind !== "media") return knownWindows.has(key) ? [] : [audio];
    if (item.silent) return [];
    const piece = resolvePiece({ ...item, loop: audio.loop }, fps);
    const start = Number(piece.samples.start);
    const measuredEnd = original && Math.abs(audio.end - original.end) > 1e-6;
    const end = measuredEnd
      ? Number(sampleOf(micros(attrMicros(audio.end))))
      : Number(piece.samples.end);
    if (end <= start) return [];
    const authored =
      !original || Math.abs(audio.mediaStart - original.mediaStart) <= 1e-6;
    const offset = sourceSampleOffset(piece);
    const slice =
      authored && !measuredEnd && !!item.loop === !!audio.loop
        ? runs.get(key)
        : undefined;
    const mediaStart =
      offset !== null && audio.playbackRate === 1 && authored
        ? Number(piece.samples.start + offset) / AUDIO_SAMPLE_RATE
        : audio.mediaStart;
    // The producer starts the track where a trimmed mount opens; its fades and lanes stay clip-local.
    const mix = mixFromHead(
      {
        fadeIn: audio.fadeIn ?? 0,
        fadeOut: audio.fadeOut ?? 0,
        automation: audio.automation ?? null,
        volume: audio.volume ?? null,
      },
      secondsOf(subtract(piece.played.start, piece.edge.start)),
      secondsOf(subtract(piece.local.end, piece.local.start)),
    );
    return [
      {
        ...audio,
        start: secondsOf(piece.played.start),
        end: measuredEnd ? audio.end : secondsOf(piece.played.end),
        mediaStart,
        ...(mix && {
          fadeIn: mix.fadeIn,
          fadeOut: mix.fadeOut,
          automation: mix.automation ?? undefined,
        }),
        samples: { start, end },
        ...(slice && {
          rampRun: {
            run: slice.run,
            from: slice.from,
            to: slice.to,
            frames: slice.frames,
            ...(audio.loop ? { loop: true } : { file: runFiles[runId(slice)] }),
          },
        }),
      },
    ];
  });
  return shareStretches(placedAudios, placed);
}
