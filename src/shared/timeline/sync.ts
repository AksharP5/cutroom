import { framesAfterOut, readClipSource, resolveClip } from "./clipTiming";
import {
  decimalFraction,
  decode,
  frames,
  nearestFrame,
  positionAtSource,
  sourceAt,
  subtract,
} from "./piece";
import type { Curve, Piece, SourceMap } from "./piece";
import { mediaName } from "../media";
import { TimelineError } from "./errors";
import { isAudioKind } from "./schema";
import type { Clip, CommandInput, Fps, Timeline } from "./schema";
import { groupClips } from "./tailShift";
import { mixSilences, trackMix } from "./tracks";

type Line = SourceMap & { curve: Curve };

const sameCurve = (a: Curve, b: Curve) =>
  typeof a === "object" && typeof b === "object"
    ? JSON.stringify(a.points) === JSON.stringify(b.points)
    : typeof a !== "object" && typeof b !== "object" && Number(a) === Number(b);

/**
 * Clips are immutable snapshots, so an edit decodes only the clips it changed, and a drift is
 * worked out again only when either source map changes, including its take offset.
 */
type Entry = {
  fps: Fps;
  /** Microseconds from the clip's take's start to its file's start. */
  shift: number;
  line: Line;
  piece?: Piece;
  drift?: { partner: Line; offset: number };
};
const lines = new WeakMap<Clip, Entry>();

/**
 * How many frames each linked clip has drifted from its picture or sound. Positive means the
 * clip plays its source later than its partner.
 * A clip's partner is its file's own picture or sound; in a synced take, the take's camera
 * picture or sound, so an angle that moves alone shows its drift and the camera keeps its own.
 * Only partners on the same speed or speed curve can drift, and a take's angles only at a
 * constant speed; clips in sync are left out. The drift is read from the two clips' source maps,
 * on the take's clock when the clips are in one.
 */
export function syncOffsets({
  clips,
  fps,
  sources,
}: Pick<Timeline, "clips" | "fps" | "sources">) {
  const groups = new Map<string, Clip[]>();
  for (const clip of clips)
    if (clip.link !== null && clip.mediaStart !== null)
      groups.set(clip.link, [...(groups.get(clip.link) ?? []), clip]);
  const takeOf = (clip: Clip) =>
    clip.src === null ? undefined : sources?.[clip.src]?.take;
  const cameras = new Map(
    Object.entries(sources ?? {}).flatMap(([src, { take, role }]) =>
      take && role === "camera" ? [[take.id, src] as const] : [],
    ),
  );
  const entryOf = (clip: Clip): Entry => {
    const shift = Math.round((takeOf(clip)?.offset ?? 0) * 1e6);
    const known = lines.get(clip);
    if (known?.fps === fps && known.shift === shift) return known;
    const { stored, curve } = readClipSource(clip);
    const entry = {
      fps,
      shift,
      line: {
        ...decode(
          { ...stored, mediaStart: stored.mediaStart + shift },
          curve,
          frames(clip.start, fps),
          fps,
        ),
        curve,
      },
    };
    lines.set(clip, entry);
    return entry;
  };
  const lineOf = (clip: Clip) => entryOf(clip).line;
  // Only a ramped pair whose zeros differ needs the whole piece; it is kept beside the map.
  const pieceOf = (clip: Clip) => {
    const entry = entryOf(clip);
    return (entry.piece ??= resolveClip(clip, fps));
  };
  const frameUs = (1e6 * fps.den) / fps.num;
  const offsets = new Map<string, number>();
  for (const group of groups.values())
    for (const clip of group) {
      const sameStoredRate = (other: Clip) =>
        other.playbackRate === clip.playbackRate &&
        other.automation === clip.automation;
      const opposite = (other: Clip) =>
        isAudioKind(other.kind) !== isAudioKind(clip.kind);
      const take = takeOf(clip);
      const camera = take && cameras.get(take.id);
      let partner: Clip | undefined;
      if (camera && camera !== clip.src) {
        const { curve } = lineOf(clip);
        if (typeof curve !== "object") {
          // Prefer the opposite kind as for a linked picture and sound, but a
          // camera with no separate sound clip still anchors the screen.
          const matches = (other: Clip) =>
            other.src === camera && sameCurve(lineOf(other).curve, curve);
          partner =
            group.find((other) => opposite(other) && matches(other)) ??
            group.find(matches);
        }
      }
      partner ??= group.find(
        (other) =>
          opposite(other) &&
          other.src === clip.src &&
          (sameStoredRate(other) ||
            sameCurve(lineOf(other).curve, lineOf(clip).curve)),
      );
      if (
        !partner ||
        // Linked cuts of one file with the same timeline and source in-points have no drift to decode.
        (partner.src === clip.src &&
          partner.start === clip.start &&
          partner.mediaStart === clip.mediaStart &&
          sameStoredRate(partner))
      )
        continue;
      const entry = entryOf(clip);
      const other = lineOf(partner);
      if (entry.drift?.partner !== other)
        entry.drift = {
          partner: other,
          offset: drift(clip, partner, entry.line, other),
        };
      if (entry.drift.offset) offsets.set(clip.id, entry.drift.offset);
    }
  return offsets;

  function drift(clip: Clip, partner: Clip, own: Line, other: Line) {
    // Two maps on one curve are one line shifted in time when their zeros agree, and at a
    // constant speed always: the shift is the distance between their curve zeros plus the
    // zeros' difference at that speed. A ramp whose zero moved is compared where this clip
    // starts, through the partner's inverse map.
    let offset: number;
    if (typeof own.curve === "object" && own.zero !== other.zero) {
      const start = frames(clip.start, fps);
      const there = positionAtSource(
        pieceOf(partner),
        sourceAt(pieceOf(clip), start),
      );
      offset = Number(nearestFrame(subtract(start, there), fps));
    } else {
      const rate =
        typeof own.curve === "object" ? null : decimalFraction(own.curve);
      const zeros = rate
        ? ((other.zero - own.zero) * Number(rate.d)) /
          (Number(rate.n) * frameUs)
        : 0;
      offset = Math.round(
        own.c - other.c + (own.tau - other.tau) / frameUs + zeros,
      );
    }
    return offset;
  }
}

/**
 * The files of a sync by sound: every named clip with a source and its linked partners, by file.
 * One offset moves a whole file, so each file must still play its source on one line at 1x. The
 * camera is `cameraId`'s file, else the file whose role is camera, else the file on the upper
 * picture track.
 */
export function syncFiles(
  timeline: Timeline,
  clipIds: readonly string[],
  cameraId?: string,
) {
  const byId = new Map(timeline.clips.map((clip) => [clip.id, clip]));
  const named = [...clipIds, ...(cameraId ? [cameraId] : [])].map((id) => {
    const clip = byId.get(id);
    if (!clip) throw new TimelineError("not_found", `No clip has id ${id}.`);
    return clip;
  });
  const links = new Set(named.map((clip) => clip.link));
  const files = new Map<string, Clip[]>();
  for (const clip of timeline.clips)
    if (
      clip.src !== null &&
      clip.mediaStart !== null &&
      (named.includes(clip) || (clip.link !== null && links.has(clip.link)))
    )
      files.set(clip.src, [...(files.get(clip.src) ?? []), clip]);
  if (files.size < 2)
    throw new TimelineError(
      "unsupported",
      "Sync by sound takes clips of two or more files.",
    );
  const rate = timeline.fps.num / timeline.fps.den;
  const angles = [...files].map(([src, clips]) => {
    if (
      clips.some((clip) => clip.playbackRate !== 1 || readClipSource(clip).lane)
    )
      throw new TimelineError(
        "unsupported",
        `${mediaName(src)} is retimed. Sync it at normal speed.`,
      );
    const zeros = clips.map((clip) => clip.start - clip.mediaStart! * rate);
    if (Math.max(...zeros) - Math.min(...zeros) > 0.01)
      throw new TimelineError(
        "unsupported",
        `${mediaName(src)} is cut. Sync it before cutting.`,
      );
    const pictures = clips.filter((clip) => !isAudioKind(clip.kind));
    return {
      src,
      clips,
      /** The timeline frame where the file's source time zero plays. */
      zero: zeros[0]!,
      upper: Math.max(-1, ...pictures.map((clip) => clip.track)),
    };
  });
  const camera =
    angles.find(({ src }) => src === byId.get(cameraId ?? "")?.src) ??
    angles.find(({ src }) => timeline.sources?.[src]?.role === "camera") ??
    angles.reduce((top, angle) => (angle.upper > top.upper ? angle : top));
  return { camera, others: angles.filter((angle) => angle !== camera) };
}

type Files = ReturnType<typeof syncFiles>;

/**
 * Commands that line up every other file with the camera, `offsets` seconds after it, as one edit:
 * whole frames by moving, the rest in each clip's source in. The camera's pictures go above the
 * screen's when the two tracks hold nothing else. Every file is linked into one group, cut where
 * a file starts or ends so each piece holds every file or one, and the take is recorded.
 */
export function syncCommands(
  timeline: Timeline,
  { camera, others }: Files,
  offsets: readonly number[],
): CommandInput[] {
  const rate = timeline.fps.num / timeline.fps.den;
  const commands: CommandInput[] = [];
  const angles = [camera, ...others].map((angle, index) => {
    const shift = index
      ? camera.zero + offsets[index - 1]! * rate - angle.zero
      : 0;
    const by = Math.ceil(shift - 1e-6);
    return { ...angle, by, later: (by - shift) / rate };
  });
  // A file that started before the camera would go before frame 0: the whole take moves later.
  const lead = Math.max(
    0,
    ...angles.flatMap(({ clips, by }) => clips.map((clip) => -clip.start - by)),
  );
  const moves = new Map<Clip, number>();
  const lengths = new Map<Clip, number>();
  for (const { clips, by, later } of angles) {
    const moved = by + lead;
    for (const clip of clips) moves.set(clip, moved);
    if (moved)
      commands.push({
        type: "move",
        clipIds: clips.map(({ id }) => id),
        by: moved,
        linked: false,
        mode: "place",
      });
    if (later > 1e-6)
      for (const clip of clips) {
        // The rest of a frame in the source in can run a clip that plays to its file's end past it.
        if (
          framesAfterOut(
            {
              ...clip,
              start: clip.start + moved,
              mediaStart: clip.mediaStart! + later,
            },
            timeline.fps,
          ) < 0
        ) {
          lengths.set(clip, clip.duration - 1);
          commands.push({
            type: "trim",
            clipId: clip.id,
            edge: "end",
            to: clip.start + moved + clip.duration - 1,
            linked: false,
          });
        }
        commands.push({
          type: "setTiming",
          clipId: clip.id,
          mediaStart: clip.mediaStart! + later,
          linked: false,
        });
      }
  }
  const pictures = (clips: Clip[]) =>
    clips.filter((clip) => !isAudioKind(clip.kind));
  const screens = others.filter(({ upper }) => upper >= 0);
  const screen = screens[0];
  const alone = (track: number, clips: Clip[]) =>
    timeline.clips.every(
      (clip) => clip.track !== track || clips.includes(clip),
    );
  if (
    screens.length === 1 &&
    screen &&
    camera.upper >= 0 &&
    camera.upper < screen.upper &&
    new Set(pictures(camera.clips).map(({ track }) => track)).size === 1 &&
    new Set(pictures(screen.clips).map(({ track }) => track)).size === 1 &&
    alone(camera.upper, camera.clips) &&
    alone(screen.upper, screen.clips)
  ) {
    const spare = Math.max(...timeline.tracks.map(({ index }) => index)) + 1;
    const lift = (clips: Clip[], from: number, to: number): CommandInput => ({
      type: "move",
      clipIds: pictures(clips).map(({ id }) => id),
      trackBy: to - from,
      linked: false,
      mode: "place",
    });
    commands.push(
      { type: "setTrack", index: spare, kind: "video" },
      lift(camera.clips, camera.upper, spare),
      lift(screen.clips, screen.upper, camera.upper),
      lift(camera.clips, spare, screen.upper),
      { type: "removeTrack", index: spare },
    );
  }
  const all = [...moves.keys()];
  const startOf = (clip: Clip) => clip.start + moves.get(clip)!;
  const endOf = (clip: Clip) =>
    startOf(clip) + (lengths.get(clip) ?? clip.duration);
  // Clips that play together share a group; pieces already cut keep their own, so the groups are
  // made afresh rather than merged, then the cuts at file edges below split them further.
  commands.push({ type: "unlink", clipIds: all.map(({ id }) => id) });
  let group: Clip[] = [];
  let end = -Infinity;
  const link = () => {
    if (group.length > 1)
      commands.push({ type: "link", clipIds: group.map(({ id }) => id) });
  };
  for (const clip of all.toSorted((a, b) => startOf(a) - startOf(b))) {
    if (startOf(clip) >= end) {
      link();
      group = [];
      end = -Infinity;
    }
    group.push(clip);
    end = Math.max(end, endOf(clip));
  }
  link();
  const edges = new Set(
    [camera, ...others].flatMap(({ clips }) => [
      Math.min(...clips.map(startOf)),
      Math.max(...clips.map(endOf)),
    ]),
  );
  // Later edges first: a cut clip keeps its id on the left, where the earlier edges are.
  for (const at of [...edges].sort((a, b) => b - a)) {
    const spanning = all.find((clip) => startOf(clip) < at && at < endOf(clip));
    if (spanning) commands.push({ type: "split", at, clipIds: [spanning.id] });
  }
  const taken = new Set(
    Object.values(timeline.sources ?? {}).flatMap(({ take }) =>
      take ? [take.id] : [],
    ),
  );
  const current = timeline.sources?.[camera.src]?.take;
  let id = current?.id;
  for (let count = taken.size + 1; !id; count++)
    if (!taken.has(`take${count}`)) id = `take${count}`;
  const synced = [camera, ...others].map(({ src, clips }, index) => ({
    src,
    offset: (current?.offset ?? 0) + (index ? offsets[index - 1]! : 0),
    role:
      !timeline.sources?.[src]?.role && pictures(clips).length
        ? index
          ? ("screen" as const)
          : ("camera" as const)
        : undefined,
  }));
  // The take's other files keep their place against the camera when the take's start moves.
  const rest = Object.entries(timeline.sources ?? {}).flatMap(
    ([src, { take }]) =>
      take?.id === id && !synced.some((file) => file.src === src)
        ? [{ src, offset: take.offset, role: undefined }]
        : [],
  );
  const take = [...synced, ...rest];
  const earliest = Math.min(...take.map(({ offset }) => offset));
  for (const { src, offset, role } of earliest ? take : synced)
    commands.push({
      type: "setSource",
      src,
      take: { id, offset: Math.round((offset - earliest) * 1e6) / 1e6 },
      ...(role && { role }),
    });
  return commands;
}

/**
 * Silences the picture files' own sound wherever a sound-only recording of the same take plays,
 * so the take is heard once. `files` are the synced files' sources.
 */
export function silenceUnderRecording(
  timeline: Timeline,
  files: readonly string[],
): CommandInput[] {
  const take = timeline.clips.filter(
    ({ src }) => src !== null && files.includes(src),
  );
  const pictured = new Set(
    take.flatMap(({ kind, src }) => (isAudioKind(kind) ? [] : [src])),
  );
  const mix = trackMix(timeline);
  const recordings = groupClips(
    take.filter((clip) => {
      if (
        pictured.has(clip.src) ||
        !clip.link ||
        !clip.enabled ||
        !clip.hasAudio ||
        clip.volume === 0 ||
        mixSilences(mix, clip)
      )
        return false;
      if (clip.authoredAudioGroupId) {
        const bus = timeline.authoredAudioGroups?.find(
          ({ id }) => id === clip.authoredAudioGroupId,
        );
        return !bus?.muted && bus?.volume !== 0;
      }
      return (
        timeline.tracks.find(({ index }) => index === clip.track)?.volume !== 0
      );
    }),
    (clip) => clip.link,
  );
  return take
    .filter(
      (clip) =>
        pictured.has(clip.src) &&
        clip.hasAudio &&
        clip.enabled &&
        !clip.audioMuted &&
        // Sync splits at file edges. If a later edit trimmed or unlinked the
        // recording, muting a whole piece could leave a gap in the sound.
        recordings
          .get(clip.link)
          ?.some(
            (other) =>
              other.start <= clip.start &&
              other.start + other.duration >= clip.start + clip.duration,
          ),
    )
    .map((clip) => ({
      type: "setClip",
      clipId: clip.id,
      ...(isAudioKind(clip.kind) ? { enabled: false } : { audioMuted: true }),
    }));
}
