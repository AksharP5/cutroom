import { z } from "zod";
import type { Clip, Timeline, Track } from "./schema.ts";
import { mixSilences, trackMix } from "./tracks.ts";

export const loudnessStems = ["dialogue", "music", "effects"] as const;
export type LoudnessStem = (typeof loudnessStems)[number];

const stems = {
  dialogue: "dialogue",
  voiceover: "dialogue",
  music: "music",
  effects: "effects",
} as const;

export function linkedPictures(clips: readonly Clip[]) {
  const pictures = new Map<string, number>();
  for (const { kind, link, track } of clips)
    if (kind === "video" && link !== null)
      pictures.set(link, Math.min(track, pictures.get(link) ?? track));
  return pictures;
}

export function clipStem(
  { kind, link }: Clip,
  role: Track["role"],
  pictures: ReadonlyMap<string, number>,
): LoudnessStem {
  if (role) return stems[role];
  return kind === "voiceover" ||
    kind === "video" ||
    (link && pictures.has(link))
    ? "dialogue"
    : "music";
}

export function clipStems(timeline: Timeline) {
  const roles = new Map(
    timeline.tracks.map(({ index, role }) => [index, role]),
  );
  const pictures = linkedPictures(timeline.clips);
  return Object.fromEntries(
    timeline.clips
      .filter((clip) => clip.hasAudio)
      .map((clip) => {
        const stem = clipStem(clip, roles.get(clip.track), pictures);
        return [clip.id, { stem, track: clip.track }];
      }),
  );
}

export const mixedBusMessage = (name: string) =>
  `Bus "${name}" mixes roles. Route the tracks to separate buses or export without stems.`;

export function stemProblem(timeline: Timeline, clips = clipStems(timeline)) {
  const groups = new Map(
    timeline.authoredAudioGroups?.map((group) => [group.id, group]),
  );
  if (!groups.size) return;
  const mix = trackMix(timeline);
  const routed = new Map<string, LoudnessStem>();
  for (const clip of timeline.clips) {
    const id = clip.authoredAudioGroupId;
    if (!id || !clip.enabled || !clip.hasAudio || mixSilences(mix, clip))
      continue;
    const group = groups.get(id);
    if (!group || group.muted) continue;
    const { stem } = clips[clip.id]!;
    const previous = routed.get(id);
    if (previous && previous !== stem)
      return mixedBusMessage(group.label || id);
    routed.set(id, stem);
  }
}

/** LUFS, LU or dB to one decimal; null when the meter's gate hears nothing. */
const level = z.number().nullable();
/** A 3-second stretch of the mix, in timeline frames with an exclusive end. */
const StretchSchema = z.object({
  start: z.int(),
  end: z.int(),
  lufs: z.number(),
});

/** The timeline's mix measured with FFmpeg's EBU R128 meter. */
export const LoudnessReportSchema = z.object({
  lufs: level,
  range: level,
  truePeak: level,
  loudest: z.array(StretchSchema),
  quietest: z.array(StretchSchema),
  stems: z.record(
    z.enum(loudnessStems),
    z.object({ lufs: level, peak: level, tracks: z.array(z.int()) }),
  ),
});
export type LoudnessReport = z.infer<typeof LoudnessReportSchema>;
