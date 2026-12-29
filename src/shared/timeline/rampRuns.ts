import { sourceTimeAt } from "@hyperframes/core/speed-ramp";
import type { HfAutomationPoint } from "@hyperframes/core/audio-automation";
import {
  AUDIO_SAMPLE_RATE,
  fraction,
  resolvePiece,
  sourceAt,
  sourceSeconds,
  stretchGroup,
} from "./piece.ts";
import type { PlacedMedia } from "./piece.ts";
import type { Fps } from "./schema.ts";

/** Prepared previews are stereo 16-bit PCM with a standard WAV header. */
export const WAV_HEADER_BYTES = 44;
export const RAMP_FRAME_BYTES = 4;
export const MAX_WAV_FRAMES = Math.floor(
  (0xffffffff - (WAV_HEADER_BYTES - 8)) / RAMP_FRAME_BYTES,
);
export const rampWavBytes = (frames: number) =>
  WAV_HEADER_BYTES + frames * RAMP_FRAME_BYTES;

/** The source curve at the first kept sample. Moving by whole samples preserves it. */
export type RampRun = {
  points: HfAutomationPoint[];
  /** Source microseconds at curve zero. */
  zero: number;
  /** How far curve zero lies past the sample it falls in, as an exact fraction of a sample. */
  phase: [numerator: string, denominator: string];
  /** The first kept sample relative to the sample containing curve zero. */
  first: number;
  /** Kept source samples, when rounding the output edges could pull in sound across the cut. */
  sourceBounds?: [start: number, end: number];
};

/**
 * The part of a run one piece plays: run samples `[from, to)`. `frames` is how far the run must
 * reach for every piece of the document that slices it.
 */
export type RunSlice = {
  run: RampRun;
  from: number;
  to: number;
  frames: number;
};

/** Source seconds at run sample `index`, on the integral every consumer shares. */
export function runSourceTime(run: RampRun, index: number) {
  const [n, d] = run.phase;
  const curve = (run.first + index - Number(n) / Number(d)) / AUDIO_SAMPLE_RATE;
  return (
    run.zero / 1e6 + sourceTimeAt({ target: "rate", points: run.points }, curve)
  );
}

/** Stretching looks both ways. Changing either edge changes the sound inside it. */
export const runKey = ({ run, frames }: Pick<RunSlice, "run" | "frames">) =>
  JSON.stringify([run, frames]);

export const runId = (slice: RunSlice & { src: string }) =>
  slice.src + "\0" + runKey(slice);

const floorDiv = (n: bigint, d: bigint) =>
  n / d - (n < 0n && n % d !== 0n ? 1n : 0n);

/**
 * Stretch touching pieces of one curve together so a razor stays seamless. A gap or an
 * independent overlapping clip needs its own source boundaries. A run too large for a WAV
 * falls back to the producer in both preview and export.
 */
export function documentRampRuns({
  fps,
  placed,
  includeRampLoops = false,
}: {
  fps: Fps;
  /** The export mixer repeats the recording from its In point before stretching. */
  includeRampLoops?: boolean;
  placed: ReadonlyMap<
    string,
    | { kind: "text" | "image" }
    | (PlacedMedia & { kind: "media"; silent?: boolean })
  >;
}) {
  const rate = BigInt(AUDIO_SAMPLE_RATE);
  type Member = {
    key: string;
    start: bigint;
    end: bigint;
    loop?: boolean;
    sourceStart: number;
    sourceEnd: number;
  };
  const families = new Map<
    string,
    { src: string; run: Omit<RampRun, "first">; members: Member[] }
  >();
  for (const [key, item] of placed) {
    if (
      item.kind !== "media" ||
      (item.loop && !includeRampLoops) ||
      item.silent ||
      typeof item.curve !== "object"
    )
      continue;
    const piece = resolvePiece(item, fps);
    if (piece.line.kind !== "ramp") continue;
    const { start, end } = piece.samples;
    if (end <= start) continue;
    const zero = piece.line.curveZero;
    const base = floorDiv(zero.n * rate, zero.d);
    const phase = fraction(zero.n * rate - base * zero.d, zero.d);
    const points = piece.line.rate.points;
    const family = item.loop
      ? key
      : `${stretchGroup(item)}\0${item.src}\0${JSON.stringify(points)}\0${piece.zero}\0${zero.n}/${zero.d}`;
    const entry = families.get(family) ?? {
      src: item.src,
      run: {
        points,
        zero: piece.zero,
        phase: [String(phase.n), String(phase.d)],
      },
      members: [],
    };
    entry.members.push({
      key,
      loop: item.loop,
      start: start - base,
      end: end - base,
      sourceStart: Math.round(
        sourceSeconds(sourceAt(piece, piece.played.start)) * AUDIO_SAMPLE_RATE,
      ),
      sourceEnd: Math.round(
        sourceSeconds(sourceAt(piece, piece.played.end)) * AUDIO_SAMPLE_RATE,
      ),
    });
    families.set(family, entry);
  }
  const runs = new Map<string, (RunSlice & { src: string }) | null>();
  for (const { src, run, members } of families.values()) {
    members.sort((a, b) => Number(a.start - b.start));
    for (let index = 0; index < members.length;) {
      const first = members[index]!.start;
      let end = members[index]!.end;
      let next = index + 1;
      while (members[next]?.start === end) end = members[next++]!.end;
      const whole: RampRun = { ...run, first: Number(first) };
      const frames = Number(end - first);
      const { sourceStart, loop } = members[index]!;
      const { sourceEnd } = members[next - 1]!;
      const startSample = runSourceTime(whole, 0) * AUDIO_SAMPLE_RATE;
      const endSample = runSourceTime(whole, frames) * AUDIO_SAMPLE_RATE;
      if (
        loop ||
        Math.round(startSample) < sourceStart ||
        Math.round(endSample) > sourceEnd
      )
        whole.sourceBounds = [sourceStart, sourceEnd];
      const fits =
        frames <= MAX_WAV_FRAMES && endSample - startSample <= MAX_WAV_FRAMES;
      for (; index < next; index++) {
        const member = members[index]!;
        runs.set(
          member.key,
          fits
            ? {
                src,
                run: whole,
                from: Number(member.start - first),
                to: Number(member.end - first),
                frames,
              }
            : null,
        );
      }
    }
  }
  return runs;
}
