import {
  clipEnd,
  mergeRanges,
  rippleTracks,
  trackName,
} from "../../shared/timeline/apply";
import { clipStems } from "../../shared/timeline/loudness";
import { isAudioKind } from "../../shared/timeline/schema";
import type { Clip, Timeline } from "../../shared/timeline/schema";
import { keymap } from "../keymap";

type Ranges = ReturnType<typeof mergeRanges>;

const rangesOf = (clips: readonly Clip[]) =>
  mergeRanges(clips.map((clip) => [clip.start, clipEnd(clip)]));

const lengthOf = (ranges: Ranges) =>
  ranges.reduce((sum, [from, to]) => sum + to - from, 0);

const sharedLength = (a: Ranges, b: Ranges) =>
  lengthOf(a) + lengthOf(b) - lengthOf(mergeRanges([...a, ...b]));

/**
 * Whether removing these clips closes their time, and what to tell the person. The time stays
 * when closing it would cut talk they only play over, as a whoosh, a title or B-roll does. Talk is
 * a voice: a clip on a Dialogue or Voiceover track, a voiceover, or a file with a script. Footage
 * heard with its own sound is talk too, unless other talk plays under most of it. Clips that
 * include the talk close up, so a rough cut does. With no talk found, the notice names the tracks
 * without a role whose sound is cut, since one may be a voice, except the `told` ones.
 */
export function closingTime(
  timeline: Timeline,
  clipIds: readonly string[],
  told?: ReadonlySet<number>,
): { ripple: boolean; notice?: string; tracks?: readonly number[] } {
  const { clips, cutWords } = timeline;
  const ids = new Set(clipIds);
  const named = clips.filter(({ id }) => ids.has(id));
  const links = new Set(named.flatMap(({ link }) => link ?? []));
  const leaves = ({ id, link }: Clip) =>
    ids.has(id) || (link !== null && links.has(link));

  const stems = clipStems(timeline);
  const tracks = new Map(timeline.tracks.map((track) => [track.index, track]));
  const heard = ({ track: index, audioMuted }: Clip) => {
    const track = tracks.get(index);
    return !!track?.enabled && !track.muted && !audioMuted;
  };
  const talkOf = (clip: Clip) => {
    const track = tracks.get(clip.track);
    const stem = stems[clip.id]?.stem;
    if (!clip.enabled || !track || !stem) return null;
    if (track.role) return stem === "dialogue" ? "voice" : null;
    if (clip.kind === "voiceover" || (clip.src && cutWords?.[clip.src]))
      return "voice";
    return stem === "dialogue" && heard(clip) ? "footage" : null;
  };

  const leaving = clips.filter(leaves);
  if (leaving.some((clip) => talkOf(clip) === "voice")) return { ripple: true };
  const rippling = rippleTracks(
    timeline,
    named.map(({ track }) => track),
  );
  const ranges = rangesOf(leaving);
  const cut = clips.filter(
    (clip) =>
      rippling.has(clip.track) &&
      ranges.some(([from, to]) => clip.start < to && from < clipEnd(clip)) &&
      !leaves(clip),
  );
  const talk = cut.filter(talkOf);
  const footage = leaving.filter((clip) => talkOf(clip) === "footage");
  const keepsTime = {
    ripple: false,
    notice: `Time not closed up because the talk plays there. To close it, mark In and Out, then ${keymap.editDelete.keys[0]}.`,
  };
  if (!footage.length) {
    if (talk.length) return keepsTime;
    const unmarked = new Set(
      cut
        .filter(
          (clip) =>
            isAudioKind(clip.kind) &&
            clip.hasAudio &&
            clip.enabled &&
            heard(clip) &&
            !tracks.get(clip.track)?.role &&
            !told?.has(clip.track),
        )
        .map(({ track }) => track),
    );
    if (!unmarked.size) return { ripple: true };
    const names = [...unmarked].map((index) => trackName(timeline, index));
    return {
      ripple: true,
      tracks: [...unmarked],
      notice: `Also cut ${names.join(", ")}. If ${names.length > 1 ? "one" : "that"} is the talk, undo and set its track's Role.`,
    };
  }

  const pictures = new Map<string, number>();
  for (const { kind, link, track } of clips)
    if (kind === "video" && link !== null)
      pictures.set(link, Math.min(track, pictures.get(link) ?? track));
  const lowestPicture = ({ link, track }: Clip) =>
    link === null ? track : (pictures.get(link) ?? track);
  const lowest = Math.min(...footage.map(lowestPicture));
  const under = talk.filter(
    (clip) => talkOf(clip) === "voice" || lowestPicture(clip) < lowest,
  );
  const span = rangesOf(footage);
  return sharedLength(span, rangesOf(under)) * 2 > lengthOf(span)
    ? keepsTime
    : { ripple: true };
}
