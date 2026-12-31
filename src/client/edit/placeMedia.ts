import {
  add,
  attrMicros,
  frames,
  micros,
  secondsOf,
  subtract,
} from "../../shared/timeline/piece";
import type { ExactTime } from "../../shared/timeline/piece";
import { applyAll, clipEnd } from "../../shared/timeline/apply";
import { TimelineError } from "../../shared/timeline/errors";
import { CommandSchema, isAudioKind } from "../../shared/timeline/schema";
import type {
  CommandInput,
  Timeline,
  Track,
} from "../../shared/timeline/schema";
import {
  destinationTracks,
  higherPlacementTrack,
} from "../../shared/timeline/tracks";
import { mediaKind } from "../../shared/media";
import { mediaAssetUrl, resolveMediaProbe } from "../mediaAsset";
import { dropPreview, placedMedia } from "../timeline/gesture";
import type { ImportDrop } from "../timeline/lanes";
import { STILL_SECONDS, mediaFormat } from "../timeline/mediaDrag";
import type { MediaDrag } from "../timeline/mediaDrag";
import { clickSelection } from "../timeline/selection";
import { useViewSettings } from "../timeline/viewSettings";
import { matchOffer } from "./projectFormat";
import { editTimeline, isNavigatingComposition, useTimeline } from "./timeline";
import { transport, useTransport } from "./transport";
import { showToast, useWorkspace } from "../workspace";

export type SourcePlacement = "insert" | "overwrite" | "replace" | "top";

/** The timeline once its tracks are ready for a clip. */
const prepared = (timeline: Timeline, commands: CommandInput[]) =>
  commands.length
    ? applyAll(
        timeline,
        commands.map((command) => CommandSchema.parse(command)),
      )
    : timeline;

export function playheadPlacementFrame() {
  const { frame, duration } = useTransport.getState();
  // The playhead stops on the last frame, so from there the clip goes after it, at the end.
  return duration > 0 && frame === duration - 1 ? duration : frame;
}

/** The imported file as a row's drag would describe it; null when its length cannot be read. */
async function importedMedia(
  projectId: string,
  path: string,
): Promise<MediaDrag | null> {
  const kind = mediaKind(path)?.kind;
  if (!kind) return null;
  if (kind === "image")
    return { kind, path, seconds: STILL_SECONDS, hasAudio: false };
  const version = useWorkspace.getState().fileChanges[path];
  const probe = await resolveMediaProbe(
    mediaAssetUrl(projectId, "probe", path, version),
  );
  const info = probe?.info;
  const seconds = kind === "video" ? info?.video?.duration : info?.duration;
  if (!info || !seconds) return null;
  return {
    kind,
    path,
    seconds,
    start: info.video?.start,
    browserPlays: info.video?.browserPlays,
    hasAudio: info.channels !== undefined,
    format: mediaFormat(info.video, version),
  };
}

/**
 * Places files dropped on the timeline from outside, once they are imported: one after another on
 * the track they were dropped on, in one undo step. Files of the other kind start at the same
 * frame on a free track, so music dropped along with footage does not cut the footage's sound.
 */
export async function placeImported(
  projectId: string,
  composition: string,
  paths: readonly string[],
  drop: ImportDrop,
) {
  const read = await Promise.all(
    paths.map((path) => importedMedia(projectId, path)),
  );
  const { view, projectId: open } = useTimeline.getState();
  if (
    open !== projectId ||
    view?.composition !== composition ||
    isNavigatingComposition(projectId)
  )
    return;
  const media = read.filter((item) => item !== null);
  if (media.length < paths.length)
    showToast(
      "Some files are in Media but not on the timeline, because their length could not be read. Check that FFmpeg is installed.",
    );
  if (!media.length) return;
  await editTimeline(
    projectId,
    "Add media",
    (timeline) => {
      const { video, audio } = destinationTracks(
        timeline.tracks,
        useViewSettings.getState().destinations,
      );
      const other = drop.track.kind === "video" ? audio : video;
      const next = { video: drop.at, audio: drop.at };
      let shown = timeline;
      return media.flatMap((item) => {
        const row = isAudioKind(item.kind) ? "audio" : "video";
        const placed = placedMedia(item, timeline.fps, composition);
        const dropped = row === drop.track.kind;
        const { track, prepare } = dropped
          ? { track: drop.track, prepare: [] }
          : higherPlacementTrack(shown, other, next[row], placed.frames);
        const { commands, shown: after } = dropPreview(
          prepared(shown, prepare),
          placed,
          track,
          next[row],
          0,
          0,
          dropped
            ? drop.create.filter(
                ({ index }) =>
                  !shown.tracks.some((existing) => existing.index === index),
              )
            : [],
          dropped ? drop.mode : "overwrite",
        );
        next[row] += placed.frames;
        shown = after;
        return [...prepare, ...commands];
      });
    },
    undefined,
    undefined,
    matchOffer(projectId, view, media.find(({ format }) => format)?.format),
  );
}

/**
 * Places media at the playhead on the destination tracks the headers show: picture on the video
 * destination, sound on the audio one, a video's own sound included. A locked destination
 * refuses the edit. Insert and Overwrite then move the playhead to the end of the new clip, so the
 * next placement follows it. Placing on top leaves it, since the clip joins what plays there, and
 * selects the clip, ready to size, move or turn down. A first drop in the empty viewer starts
 * at zero and leaves the new clip selected with its opening frame visible.
 */
export function placeAtPlayhead(
  projectId: string,
  media: MediaDrag,
  placement: SourcePlacement | "first",
  /** Runs with the accepted preview, before the server replies. */
  onPlace?: () => void,
  sourceTime?: ExactTime,
  options?: {
    at?: number;
    destinations?: ReturnType<typeof useViewSettings.getState>["destinations"];
  },
) {
  const { frame } = useTransport.getState();
  const first = placement === "first";
  const mode = first ? "insert" : placement;
  const targetAt = first ? 0 : (options?.at ?? playheadPlacementFrame());
  let end = targetAt;
  let saved = () => {};
  return editTimeline(
    projectId,
    mode === "replace"
      ? "Replace from source"
      : mode === "top"
        ? "Place source on top"
        : "Add media",
    (timeline) => {
      const { video, audio, videoEnabled, audioEnabled } = destinationTracks(
        timeline.tracks,
        options?.destinations ?? useViewSettings.getState().destinations,
      );
      const placed = placedMedia(
        media,
        timeline.fps,
        useTimeline.getState().composition,
      );
      end = targetAt + placed.frames;
      const picture = !isAudioKind(media.kind) && videoEnabled;
      const sound =
        audioEnabled &&
        (isAudioKind(media.kind) ||
          (placed.kind === "video" && placed.hasAudio === true));
      if (!picture && !sound) {
        showToast("Enable a destination to place this source", null, {
          tone: "info",
          transient: true,
        });
        return [];
      }
      const destination = picture ? video : audio;
      if (mode === "replace") {
        const target = timeline.clips.find(
          (clip) =>
            clip.track === destination.index &&
            clip.start <= frame &&
            frame < clipEnd(clip),
        );
        if (!target)
          throw new TimelineError(
            "not_found",
            "Move the playhead over a clip on the destination track.",
          );
        const partners = target.link
          ? timeline.clips.filter(
              (clip) => clip.id !== target.id && clip.link === target.link,
            )
          : [];
        const partner = partners[0];
        if (
          (picture && sound && partners.length > 1) ||
          (picture &&
            sound &&
            partner &&
            (!isAudioKind(partner.kind) ||
              partner.start !== target.start ||
              partner.duration !== target.duration))
        )
          throw new TimelineError(
            "unsupported",
            "Replace needs the picture and its linked sound to have matching edges.",
          );
        const start =
          placed.kind === "image" || !sourceTime
            ? frames(0, timeline.fps)
            : subtract(sourceTime, frames(frame - target.start, timeline.fps));
        const endInSource = add(start, frames(target.duration, timeline.fps));
        if (
          placed.kind !== "image" &&
          (start.n < 0n ||
            subtract(endInSource, micros(attrMicros(media.seconds))).n > 0n)
        )
          throw new TimelineError(
            "out_of_bounds",
            "The source playhead needs enough media on both sides to fill this clip.",
          );
        if (placed.kind === "composition" && start.n !== 0n)
          throw new TimelineError(
            "unsupported",
            "Replace a composition from its first frame.",
          );
        end = frame;
        const replacement = dropPreview(
          timeline,
          {
            ...placed,
            kind: picture ? placed.kind : "audio",
            frames: target.duration,
            mediaStart: (media.start ?? 0) + secondsOf(start),
            hasAudio: sound,
          },
          destination,
          target.start,
          target.start,
          0,
        );
        return replacement.commands.map((command): CommandInput =>
          picture && sound && partner && command.type === "insert"
            ? { ...command, linkedAudio: { track: partner.track } }
            : command,
        );
      }
      if (mode === "top") {
        const { track, prepare } = higherPlacementTrack(
          timeline,
          destination,
          targetAt,
          placed.frames,
        );
        return [
          ...prepare,
          ...dropPreview(
            prepared(timeline, prepare),
            {
              ...placed,
              kind: picture ? placed.kind : "audio",
              hasAudio: sound,
            },
            track,
            targetAt,
            targetAt,
            0,
          ).commands,
        ];
      }
      if (!picture)
        return dropPreview(
          timeline,
          { ...placed, kind: "audio" },
          audio,
          targetAt,
          targetAt,
          0,
          [],
          mode,
        ).commands;
      const missing =
        sound && !timeline.tracks.some((track) => track.index === audio.index);
      return dropPreview(
        timeline,
        { ...placed, hasAudio: sound },
        video,
        targetAt,
        targetAt,
        0,
        missing ? [audio] : [],
        mode,
      ).commands.map((command): CommandInput =>
        sound && command.type === "insert"
          ? { ...command, linkedAudio: { track: audio.index } }
          : command,
      );
    },
    undefined,
    (timeline, commands) => {
      const id = commands.find((command) => command.type === "insert")?.clip.id;
      if (!first && mode !== "top") saved = transport.follow(end);
      else if (id)
        useTimeline.setState(({ selection, linkedSelection }) => ({
          selection: clickSelection(
            timeline,
            [],
            selection,
            id,
            { toggle: false, range: false, alone: false },
            linkedSelection,
          ),
        }));
      onPlace?.();
    },
    first
      ? matchOffer(projectId, useTimeline.getState().view, media.format)
      : undefined,
  ).finally(() => saved());
}
