import {
  clipEnd,
  mergeRanges,
  rippleTracks,
} from "../../shared/timeline/apply";
import { clipStems } from "../../shared/timeline/loudness";
import type { Clip, Timeline } from "../../shared/timeline/schema";

type Ranges = ReturnType<typeof mergeRanges>;

const rangesOf = (clips: readonly Clip[]) =>
  mergeRanges(clips.map((clip) => [clip.start, clipEnd(clip)]));

const lengthOf = (ranges: Ranges) =>
  ranges.reduce((sum, [from, to]) => sum + to - from, 0);

const sharedLength = (a: Ranges, b: Ranges) =>
  lengthOf(a) + lengthOf(b) - lengthOf(mergeRanges([...a, ...b]));

/**
 * Whether closing the time these clips leave would cut talk they only play over, as a whoosh, a
 * title or B-roll does. Talk is a voice: a clip on a Dialogue or Voiceover track, a voiceover, or
 * a file with a script. Footage heard with its own sound is talk too, unless other talk plays
 * under most of it. False when the clips include the talk, so a rough cut closes up.
 */
export function playsOverTalk(timeline: Timeline, clipIds: readonly string[]) {
  const { clips, cutWords } = timeline;
  const ids = new Set(clipIds);
  const named = clips.filter(({ id }) => ids.has(id));
  const links = new Set(named.flatMap(({ link }) => link ?? []));
  const leaves = ({ id, link }: Clip) =>
    ids.has(id) || (link !== null && links.has(link));

  const stems = clipStems(timeline);
  const tracks = new Map(timeline.tracks.map((track) => [track.index, track]));
  const talkOf = (clip: Clip) => {
    const track = tracks.get(clip.track);
    const stem = stems[clip.id]?.stem;
    if (!clip.enabled || !track || !stem) return null;
    if (track.role) return stem === "dialogue" ? "voice" : null;
    if (clip.kind === "voiceover" || (clip.src && cutWords?.[clip.src]))
      return "voice";
    const heard = track.enabled && !track.muted && !clip.audioMuted;
    return stem === "dialogue" && heard ? "footage" : null;
  };

  const leaving = clips.filter(leaves);
  if (leaving.some((clip) => talkOf(clip) === "voice")) return false;
  const rippling = rippleTracks(
    timeline,
    named.map(({ track }) => track),
  );
  const ranges = rangesOf(leaving);
  const talk = clips.filter(
    (clip) =>
      rippling.has(clip.track) &&
      ranges.some(([from, to]) => clip.start < to && from < clipEnd(clip)) &&
      !leaves(clip) &&
      talkOf(clip),
  );
  const footage = leaving.filter((clip) => talkOf(clip) === "footage");
  if (!talk.length || !footage.length) return talk.length > 0;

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
  return sharedLength(span, rangesOf(under)) * 2 > lengthOf(span);
}
