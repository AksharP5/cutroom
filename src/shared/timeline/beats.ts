import { z } from "zod";
import { localMediaPath } from "../media";
import { clipEnd } from "./apply";
import { resolveClip } from "./clipTiming";
import { frames, secondsAtSource, sourceAt, sourceSeconds } from "./piece";
import type { Clip, Fps } from "./schema";

/** Where a project keeps the beats of its media, one HyperFrames beat file per media file. */
export const BEATS_DIRECTORY = "beats";

/** A beat in its media file: seconds from the file's start, and how strong it is, from 0 to 1. */
const BeatSchema = z.object({ time: z.number(), strength: z.number() });
export type Beat = z.infer<typeof BeatSchema>;

export const BeatFilesSchema = z.object({
  files: z.array(
    z.object({
      /** The media file's path in the project. */
      path: z.string(),
      beats: z.array(BeatSchema),
    }),
  ),
});
export type BeatFiles = z.infer<typeof BeatFilesSchema>;

const beatFrames = z
  .array(z.int().nonnegative())
  .min(1)
  .max(2_000)
  .describe("Timeline frames inside the clip");
export const BeatsEditSchema = z.object({
  clipId: z.string().min(1).max(200).describe("A clip with sound"),
  edit: z.discriminatedUnion("action", [
    z.object({ action: z.literal("find") }),
    z.object({ action: z.literal("add"), frames: beatFrames }),
    z.object({ action: z.literal("remove"), frames: beatFrames }),
    z.object({ action: z.literal("clear") }),
  ]),
});
export type BeatsEdit = z.infer<typeof BeatsEditSchema>;

export const ClipBeatsSchema = z.object({
  path: z.string(),
  /** Beats in the whole file. */
  count: z.number(),
  /** The timeline frames of the beats this clip plays. */
  frames: z.array(z.number()),
  bpm: z.number().optional(),
  /** False when the tempo is a guess. */
  steady: z.boolean().optional(),
});
export type ClipBeats = z.infer<typeof ClipBeatsSchema>;

/** Seconds into its file that a clip plays at a timeline frame. */
export const beatTimeAt = (clip: Clip, fps: Fps, frame: number) =>
  sourceSeconds(sourceAt(resolveClip(clip, fps), frames(frame, fps)));

type PlacedBeat = { frame: number; strength: number };
const placed = new WeakMap<
  Clip,
  { beats: readonly Beat[]; fps: Fps; shown: readonly PlacedBeat[] }
>();

/** The beats a clip plays, on the timeline frames nearest them, in order. `beats` are sorted. */
export function clipBeats(
  clip: Clip,
  beats: readonly Beat[],
  fps: Fps,
): readonly PlacedBeat[] {
  if (clip.mediaStart === null) return [];
  const known = placed.get(clip);
  if (known?.beats === beats && known.fps === fps) return known.shown;
  const piece = resolveClip(clip, fps);
  const from = beatTimeAt(clip, fps, clip.start) - 1;
  let low = 0;
  let high = beats.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (beats[middle]!.time < from) low = middle + 1;
    else high = middle;
  }
  const shown: PlacedBeat[] = [];
  for (let index = low; index < beats.length; index++) {
    const { time, strength } = beats[index]!;
    const frame = Math.round(
      (secondsAtSource(piece, time) * fps.num) / fps.den,
    );
    if (frame >= clipEnd(clip)) break;
    if (frame < clip.start || shown.at(-1)?.frame === frame) continue;
    shown.push({ frame, strength });
  }
  placed.set(clip, { beats, fps, shown });
  return shown;
}

/** The beats a clip plays, on timeline frames. */
export type BeatsOf = (clip: Clip) => ReturnType<typeof clipBeats>;

/** Reads a composition's clips against the project's beats; null while no file has any. */
export const beatsIn = (
  files: ReadonlyMap<string, readonly Beat[]>,
  composition: string,
  fps: Fps,
): BeatsOf | null =>
  files.size
    ? (clip) => {
        const path =
          clip.hasAudio && clip.src
            ? localMediaPath(composition, clip.src)
            : null;
        const beats = path === null ? undefined : files.get(path);
        return beats ? clipBeats(clip, beats, fps) : [];
      }
    : null;
