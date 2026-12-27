import type {
  AudioTrackRole,
  Clip,
  CommandInput,
  Timeline,
  Track,
} from "./schema";
import type { TimelineViewSettings } from "./view";

export const audioTrackRoleLabels: Record<AudioTrackRole, string> = {
  dialogue: "Dialogue",
  voiceover: "Voiceover",
  music: "Music",
  effects: "Effects",
};

export const newTrack = (index: number, kind: Track["kind"]): Track => ({
  index,
  kind,
  name: null,
  locked: false,
  autoSelect: true,
  syncLock: true,
  enabled: true,
  muted: false,
  solo: false,
  volume: 1,
  fx: [],
});

/** Indexes are stable identities, shared with HTML's data-track-index. */
export const nextTrackIndex = (tracks: readonly Track[]) =>
  Math.max(-1, ...tracks.map((track) => track.index)) + 1;

/** Every timeline shows a video and an audio track, so a kind it lacks gets an empty one. */
export function shownTracks(tracks: readonly Track[]) {
  const shown = [...tracks];
  for (const kind of ["video", "audio"] as const) {
    if (shown.some((track) => track.kind === kind)) continue;
    let index = 0;
    while (shown.some((track) => track.index === index)) index++;
    shown.push(newTrack(index, kind));
  }
  return shown;
}

/**
 * Where placing media without a drag puts picture and sound: the chosen track of each kind while
 * the timeline has it, otherwise the first one, which the headers show as V1 and A1.
 */
export function destinationTracks(
  tracks: readonly Track[],
  chosen: TimelineViewSettings["destinations"],
) {
  const shown = shownTracks(tracks);
  const of = (kind: Track["kind"]) =>
    shown.find(
      (track) => track.kind === kind && track.index === chosen[kind],
    ) ?? shown.find((track) => track.kind === kind)!;
  return {
    video: of("video"),
    audio: of("audio"),
    videoEnabled: chosen.videoEnabled !== false,
    audioEnabled: chosen.audioEnabled !== false,
  };
}

/**
 * Sound can be muted independently of picture, including embedded audio in authored video. While
 * anything is soloed, a clip sounds when its track or its bus is soloed; mute wins over solo.
 */
export function trackMix(
  timeline: Pick<Timeline, "tracks" | "authoredAudioGroups">,
) {
  const soloGroups = new Set(
    (timeline.authoredAudioGroups ?? []).flatMap(({ id, solo }) =>
      solo ? [id] : [],
    ),
  );
  const solo =
    soloGroups.size > 0 ||
    timeline.tracks.some((track) => track.kind === "audio" && track.solo);
  const hidden = new Set<number>();
  const muted = new Set<number>();
  /** Tracks only another solo silences, where a clip in a soloed bus still sounds. */
  const soloedOut = new Set<number>();
  for (const track of timeline.tracks) {
    const off = !track.enabled || track.muted;
    const silent = off || (solo && !track.solo);
    if (silent) muted.add(track.index);
    if (!off && silent) soloedOut.add(track.index);
    if (!track.enabled || (track.kind === "audio" && silent))
      hidden.add(track.index);
  }
  return { hidden, muted, solo, soloedOut, soloGroups };
}

export type TrackMix = ReturnType<typeof trackMix>;

const soloedBus = (
  mix: TrackMix,
  clip: Pick<Clip, "track" | "authoredAudioGroupId">,
) =>
  clip.authoredAudioGroupId !== undefined &&
  mix.soloGroups.has(clip.authoredAudioGroupId) &&
  mix.soloedOut.has(clip.track);

/** Whether the mix hides this clip: a disabled track, or an audio track that is silent for it. */
export const mixHides = (
  mix: TrackMix,
  clip: Pick<Clip, "track" | "authoredAudioGroupId">,
) => mix.hidden.has(clip.track) && !soloedBus(mix, clip);

/** Whether the clip's own mute or the mix silences its sound, picture aside. */
export const mixSilences = (
  mix: TrackMix,
  clip: Pick<Clip, "track" | "authoredAudioGroupId" | "audioMuted">,
) =>
  clip.audioMuted === true ||
  (mix.muted.has(clip.track) && !soloedBus(mix, clip));

export const clipVisible = (clip: Clip, mix: TrackMix) =>
  clip.enabled && !mixHides(mix, clip);

/** Moves what `index` and the video tracks above it hold up one, leaving an empty track there. */
function openVideoTrack(
  { tracks, clips }: Pick<Timeline, "tracks" | "clips">,
  index: number,
): CommandInput[] {
  const { name, autoSelect, syncLock, enabled, muted, volume } = newTrack(
    index,
    "video",
  );
  const plain = { name, autoSelect, syncLock, enabled, muted, volume, fx: [] };
  let to = nextTrackIndex(tracks);
  return [
    { type: "setTrack", index: to, kind: "video" },
    ...tracks
      .filter((track) => track.kind === "video" && track.index >= index)
      .toSorted((a, b) => b.index - a.index)
      .flatMap((track): CommandInput[] => {
        const target = to;
        to = track.index;
        const clipIds = clips
          .filter((clip) => clip.track === track.index)
          .map(({ id }) => id);
        return [
          ...(track.locked
            ? [
                {
                  type: "setTrack",
                  index: track.index,
                  locked: false,
                } as const,
              ]
            : []),
          ...(clipIds.length
            ? [
                {
                  type: "move",
                  clipIds,
                  trackBy: target - track.index,
                  linked: false,
                  mode: "place",
                } as const,
              ]
            : []),
          {
            type: "setTrack",
            index: target,
            name: track.name,
            locked: track.locked,
            autoSelect: track.autoSelect,
            syncLock: track.syncLock,
            enabled: track.enabled,
            muted: track.muted,
            volume: track.volume,
            fx: track.fx,
          },
        ];
      }),
    { type: "setTrack", index, ...plain },
  ];
}

/** Moves a clip from above the captions on `captions` to a track of its own just under them. */
export function putUnderCaptions(
  timeline: Pick<Timeline, "tracks" | "clips">,
  clip: Clip,
  captions: number,
): CommandInput[] {
  const own = timeline.tracks.find(({ index }) => index === clip.track);
  // Opening a track under the captions moves the clip's own track up one too.
  const raised = Math.min(
    nextTrackIndex(timeline.tracks),
    ...timeline.tracks
      .filter(({ kind, index }) => kind === "video" && index > clip.track)
      .map(({ index }) => index),
  );
  const alone = !timeline.clips.some(
    ({ id, track }) => id !== clip.id && track === clip.track,
  );
  return [
    ...openVideoTrack(timeline, captions),
    {
      type: "move",
      clipIds: [clip.id],
      trackBy: captions - raised,
      linked: false,
      mode: "place",
    },
    ...(alone && own?.name === null
      ? [{ type: "removeTrack", index: raised } as const]
      : []),
  ];
}

/**
 * Where a clip goes to show over the footage from `at` to `at + duration` without cutting anything:
 * the first enabled, unlocked track above the destination with that range free. A picture never
 * goes under footage or an image showing there, which would hide it, but can go under a cutout.
 * It goes under captions showing there, so it never hides them; footage above them hides them
 * unless it is scaled down or cropped, as a camera inset is. With no such track there is a new
 * one, under those captions or at the top. `prepare` makes the tracks, before the clip goes in.
 * `overGraphics` puts it above scenes, titles and other graphics showing there too.
 */
export function higherPlacementTrack(
  timeline: Pick<Timeline, "tracks" | "clips">,
  destination: Track,
  at: number,
  duration: number,
  overGraphics = false,
): { track: Track; prepare: CommandInput[] } {
  const during = timeline.clips.filter(
    (clip) => clip.start < at + duration && clip.start + clip.duration > at,
  );
  const shown =
    destination.kind === "video"
      ? during.filter(
          (clip) =>
            clip.enabled &&
            timeline.tracks.some(
              ({ index, enabled }) => index === clip.track && enabled,
            ),
        )
      : [];
  const footage = shown.filter(
    (clip) =>
      !clip.background && (clip.kind === "video" || clip.kind === "image"),
  );
  const captions = Math.min(
    ...shown
      .filter(
        (clip) =>
          clip.captions &&
          !footage.some(
            (cover) =>
              cover.track > clip.track &&
              cover.start <= Math.max(at, clip.start) &&
              (cover.scaleX ?? 1) >= 1 &&
              (cover.scaleY ?? 1) >= 1 &&
              !cover.crop,
          ),
      )
      .map(({ track }) => track),
  );
  const under = overGraphics
    ? shown.filter(
        (clip) => !clip.background && !clip.captions && !clip.adjustment,
      )
    : footage;
  const below = Math.max(
    ...[destination.index, ...under.map(({ track }) => track)].filter(
      (index) => index < captions,
    ),
  );
  const free = shownTracks(timeline.tracks).find(
    (track) =>
      track.kind === destination.kind &&
      track.index > below &&
      track.index < captions &&
      track.enabled &&
      !track.locked &&
      !during.some((clip) => clip.track === track.index),
  );
  if (free) return { track: free, prepare: [] };
  if (captions < Infinity)
    return {
      track: newTrack(captions, "video"),
      prepare: openVideoTrack(timeline, captions),
    };
  const track = newTrack(
    nextTrackIndex([...timeline.tracks, destination]),
    destination.kind,
  );
  return {
    track,
    prepare: [destination, track]
      .filter(
        ({ index }) => !timeline.tracks.some((track) => track.index === index),
      )
      .map(({ index, kind }) => ({ type: "setTrack", index, kind })),
  };
}
