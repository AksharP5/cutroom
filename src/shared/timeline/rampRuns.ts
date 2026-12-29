import { sourceTimeAt } from "@hyperframes/core/speed-ramp";
import type { HfAutomationPoint } from "@hyperframes/core/audio-automation";
import {
  AUDIO_SAMPLE_RATE,
  fraction,
  resolvePiece,
  secondsOf,
  sourceAt,
  sourceSeconds,
  stretchGroup,
  subtract,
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

export function isSlowed(rate: string | number | undefined) {
  const speed = Number(rate);
  return speed > 0 && speed < 1;
}

/** Apply the mount trim on its own frame grid before rounding the source In. */
export function slowMediaStart(item: PlacedMedia, rate: number) {
  const played = item.played ?? item.edge;
  const head = secondsOf(subtract(played.start, item.edge.start));
  return item.stored.mediaStart / 1e6 + head * rate;
}

export type ConstantPiece = {
  src: string;
  start: number;
  end: number;
  mediaStart: number;
  playbackRate: number;
  samples: { start: number; end: number };
  loop?: boolean;
};

/** An overlapping layer can sit between the two sides of a razor in document order. */
function touchingRuns<
  T extends { start: number | bigint; end: number | bigint },
>(pieces: T[], continues?: (first: T, next: T) => boolean) {
  const runs: T[][] = [];
  const ending = new Map<number | bigint, T[][]>();
  pieces.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  for (const piece of pieces) {
    const run =
      ending
        .get(piece.start)
        ?.find(
          (parts) =>
            parts.at(-1)!.end === piece.start &&
            (!continues || continues(parts[0]!, piece)),
        ) ?? [];
    if (!run.length) runs.push(run);
    run.push(piece);
    const matches = ending.get(piece.end);
    if (matches) matches.push(run);
    else ending.set(piece.end, [run]);
  }
  return runs;
}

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
export function constantRuns<T extends ConstantPiece>(
  pieces: T[],
  laneFor: (piece: T) => string,
) {
  const groups = touchingRuns(
    pieces.map((piece) => ({ ...piece.samples, piece, lane: laneFor(piece) })),
    ({ piece: first, lane }, { piece, lane: other, end }) =>
      !first.loop &&
      !piece.loop &&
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
  const shared = new Map<T, RunSlice & { loop?: boolean }>();
  for (const members of groups) {
    const first = members[0]!.piece;
    const last = members.at(-1)!.piece;
    // Apply the speed before rounding. A fractional frame can add several discarded
    // samples to a fast clip when the mixer derives its read from the output length.
    const frames = last.samples.end - first.samples.start;
    const duration = last.end - first.start;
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
      points: [{ t: 0, v: first.playbackRate }],
      zero: Math.round(first.mediaStart * 1e6),
      phase: ["0", "1"],
      first: 0,
      sourceBounds: [Math.round(sourceStart), sourceEnd],
    };
    for (const { piece, start, end } of members)
      shared.set(piece, {
        run,
        ...(first.loop && { loop: true }),
        from: start - first.samples.start,
        to: end - first.samples.start,
        frames,
      });
  }
  return shared;
}

/**
 * Stretch touching pieces of one curve together so a razor stays seamless. A gap or an
 * independent overlapping clip needs its own source boundaries. A run too large for a WAV
 * falls back to the producer in both preview and export.
 */
export function documentRampRuns({
  fps,
  placed,
  includeSlow = false,
  includeRampLoops = false,
}: {
  fps: Fps;
  /** The preview prepares slow clips here. Exports stretch them at the source bit depth. */
  includeSlow?: boolean;
  /** Only the export mixer reads and repeats the physical In-to-end cycle. */
  includeRampLoops?: boolean;
  placed: ReadonlyMap<
    string,
    | { kind: "text" | "image" }
    | (PlacedMedia & { kind: "media"; silent?: boolean })
  >;
}) {
  const rate = BigInt(AUDIO_SAMPLE_RATE);
  const slow: (ConstantPiece & { key: string; lane: string })[] = [];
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
      (item.loop && (!includeRampLoops || typeof item.curve !== "object")) ||
      item.silent ||
      (typeof item.curve !== "object" && !(includeSlow && isSlowed(item.curve)))
    )
      continue;
    const piece = resolvePiece(item, fps);
    const { start, end } = piece.samples;
    if (end <= start) continue;
    if (piece.line.kind === "exact") {
      const playbackRate = Number(item.curve);
      slow.push({
        key,
        lane: stretchGroup(item),
        src: item.src,
        start: secondsOf(piece.played.start),
        end: secondsOf(piece.played.end),
        mediaStart: slowMediaStart(item, playbackRate),
        playbackRate,
        samples: { start: Number(start), end: Number(end) },
      });
      continue;
    }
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
    for (const parts of touchingRuns(members)) {
      const { start: first, sourceStart, loop } = parts[0]!;
      const { end, sourceEnd } = parts.at(-1)!;
      const whole: RampRun = { ...run, first: Number(first) };
      const frames = Number(end - first);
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
      for (const member of parts) {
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
  for (const [{ key, src }, slice] of constantRuns(slow, (piece) => piece.lane))
    runs.set(key, slice.frames <= MAX_WAV_FRAMES ? { src, ...slice } : null);
  return runs;
}
