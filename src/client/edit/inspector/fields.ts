import {
  audioDbToGain,
  audioGainToDb,
  audioGainToText,
  MAX_AUDIO_GAIN_DB,
} from "@hyperframes/core/audio-gain";
import type { Selection } from "../../timeline/selection";
import { clipEnd, frameTime, toFrames } from "../../../shared/timeline/apply";
import { isAudioKind } from "../../../shared/timeline/schema";
import type {
  Clip,
  CommandInput,
  Fps,
  Timeline,
} from "../../../shared/timeline/schema";
import { clipVisible, trackMix } from "../../../shared/timeline/tracks";
import { formatPercent } from "../../../shared/timeline/labels";
import {
  formatTimecode,
  parseTimecode,
} from "../../../shared/timeline/timecode";

export type FieldUnit =
  | "timecode"
  | "frames"
  | "percent"
  | "gain"
  | "pixels"
  | "degrees"
  | "number"
  | "seconds";

/** The gain floor shared with the timeline line: at or below it a clip is silent. */
export const SILENCE_DB = -60;
export type TimingField = "start" | "duration" | "speed" | "sourceIn";

/** Typed gain as linear gain: dB with or without the unit, and -∞ or anything from -60 dB down as silence. */
export function parseGain(text: string) {
  const input = text.trim();
  if (/^-\s*(?:∞|inf(?:inity)?)(?:\s*dB)?$/i.test(input)) return 0;
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)\s*(?:dB)?$/i.test(input))
    throw new Error("Enter gain in dB, such as -6 dB, or -∞ for silence.");
  const db = Number.parseFloat(input);
  // The timeline line and stepping treat -60 dB as silence; typing below it means the same.
  if (db <= SILENCE_DB) return 0;
  const gain = audioDbToGain(db);
  if (!Number.isFinite(db) || !Number.isFinite(gain) || gain === 0)
    throw new Error("Gain is outside the supported range.");
  return gain;
}

export function parseField(text: string, unit: FieldUnit, fps: Fps): number {
  const input = text.trim();
  if (unit === "number" || unit === "seconds") {
    const literal = unit === "seconds" ? input.replace(/\s*s$/, "") : input;
    if (
      !/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i.test(literal) ||
      !Number.isFinite(Number(literal))
    )
      throw new Error(
        unit === "seconds"
          ? "Enter seconds, such as 0.5 s."
          : "Enter a number, such as 0.5.",
      );
    return Number(literal);
  }
  if (unit === "pixels") {
    if (
      !/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)\s*(?:px)?$/.test(input) ||
      !Number.isFinite(Number.parseFloat(input))
    )
      throw new Error("Enter a position in pixels, such as -40 px.");
    return Number.parseFloat(input);
  }
  if (unit === "degrees") {
    if (
      !/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)\s*(?:°|deg)?$/.test(input) ||
      !Number.isFinite(Number.parseFloat(input))
    )
      throw new Error("Enter an angle in degrees, such as -15°.");
    return Number.parseFloat(input);
  }
  if (unit === "gain") return parseGain(input);
  if (unit === "frames" && /^\d+$/.test(input))
    return Number.parseInt(input, 10);
  if (unit === "timecode" || unit === "frames") {
    if (/^\d+(?:\.\d+)?\s*s$/.test(input))
      return toFrames(Number.parseFloat(input), fps);
    if (/^\d+\s*f$/.test(input)) return Number.parseInt(input, 10);
    if (/^\d{1,2}:\d{2}:\d{2}:\d{2}$/.test(input) || /^\d{1,8}$/.test(input)) {
      const frame = parseTimecode(input.replaceAll(":", ""), fps);
      if (frame !== null) return frame;
    }
    throw new Error("Use HH:MM:SS:FF, seconds with s, or frames with f.");
  }
  if (!/^-?\d+(?:\.\d+)?\s*%?$/.test(input))
    throw new Error("Enter a percentage, such as 75%.");
  return Number(`${input.replace(/\s*%$/, "")}e-2`);
}

export const formatField = (value: number | null, unit: FieldUnit, fps: Fps) =>
  value === null
    ? "Auto"
    : unit === "number"
      ? String(value)
      : unit === "seconds"
        ? `${value} s`
        : unit === "pixels"
          ? `${value} px`
          : unit === "degrees"
            ? `${value}°`
            : unit === "gain"
              ? audioGainToText(value)
              : unit === "timecode"
                ? formatTimecode(value, fps)
                : unit === "frames"
                  ? `${value} f`
                  : formatPercent(value);

/** Clip × track gain as shown, uncapped by HyperFrames' +12 dB clip formatter. Products
 * that read the same are the same; null when there is nothing to combine.
 */
export function combinedGainText(gains: readonly number[]) {
  const labels = new Set(
    gains.map((gain) => {
      if (gain <= 0) return "-∞ dB";
      const db = Math.round(20 * Math.log10(gain) * 10) / 10;
      return `${db > 0 ? "+" : ""}${db.toFixed(1)} dB`;
    }),
  );
  if (!labels.size) return null;
  return labels.size > 1 ? "Mixed" : [...labels][0]!;
}

/** Uses the same move and trim commands as the timeline, with source timing shared by linked media. */
export function timingCommands(
  timeline: Timeline,
  clipId: string,
  field: TimingField,
  value: number,
): CommandInput[] {
  const clip = timeline.clips.find((item) => item.id === clipId);
  if (!clip) throw new Error("This clip was removed.");
  if (field === "start")
    return value === clip.start
      ? []
      : [
          {
            type: "move",
            clipIds: [clipId],
            by: value - clip.start,
            mode: "place",
          },
        ];
  if (field === "duration")
    return value === clip.duration
      ? []
      : [{ type: "trim", clipId, edge: "end", to: clip.start + value }];
  if (field === "speed")
    return value === clip.playbackRate
      ? []
      : [{ type: "setTiming", clipId, playbackRate: value }];
  const mediaStart = frameTime(value, timeline.fps);
  return mediaStart === clip.mediaStart
    ? []
    : [{ type: "setTiming", clipId, mediaStart }];
}

/** Where a bounded value sits in its range, 0 to 1: gain on its dB scale from silence. */
export function fieldFill(
  value: number,
  unit: FieldUnit,
  min: number,
  max: number,
) {
  const share =
    unit === "gain"
      ? ((value > 0 ? audioGainToDb(value) : SILENCE_DB) - SILENCE_DB) /
        (MAX_AUDIO_GAIN_DB - SILENCE_DB)
      : (value - min) / (max - min);
  return Math.max(0, Math.min(1, share));
}

/** Gain gestures travel in dB, with the same silence floor and conversion as the timeline line. */
export function stepField(value: number, delta: number, unit: FieldUnit) {
  if (unit === "gain") {
    const db = Math.max(
      SILENCE_DB,
      Math.min(
        MAX_AUDIO_GAIN_DB,
        (value > 0 ? audioGainToDb(value) : SILENCE_DB) + delta,
      ),
    );
    return db <= SILENCE_DB ? 0 : audioDbToGain(Math.round(db * 10) / 10);
  }
  if (unit === "pixels" || unit === "degrees" || unit === "number")
    return Number((value + delta).toFixed(6));
  if (unit === "seconds") return Number((value + delta * 0.01).toFixed(6));
  return unit === "timecode" || unit === "frames"
    ? Math.round(value + delta)
    : value + delta * 0.01;
}

/** Several selected clips with no one subject: those the picture can show at a frame and move. */
export function selectedGroup(
  timeline: Timeline,
  selection: Selection,
  frame: number,
): Clip[] {
  if (selection.ids.size < 2 || inspectorSubject(timeline, selection))
    return [];
  const mix = trackMix(timeline);
  const locked = new Set(
    timeline.tracks.flatMap(({ index, locked }) => (locked ? [index] : [])),
  );
  return timeline.clips.filter(
    (clip) =>
      selection.ids.has(clip.id) &&
      clip.start <= frame &&
      frame < clipEnd(clip) &&
      !isAudioKind(clip.kind) &&
      !clip.adjustment &&
      !locked.has(clip.track) &&
      clipVisible(clip, mix),
  );
}

/** A full linked group is one subject. Alt-selection can still inspect one partner alone. */
export function inspectorSubject(timeline: Timeline, selection: Selection) {
  const members = timeline.clips.filter((clip) => selection.ids.has(clip.id));
  const first = members[0];
  if (!first) return null;
  if (
    members.length > 1 &&
    (!first.link ||
      members.some((clip) => clip.link !== first.link) ||
      timeline.clips.some(
        (clip) => clip.link === first.link && !selection.ids.has(clip.id),
      ))
  )
    return null;
  const anchor = members.find((clip) => clip.id === selection.anchor);
  const clip =
    anchor?.kind === "video"
      ? anchor
      : (members.find((clip) => clip.kind === "video") ?? anchor ?? first);
  const partners = members.filter((clip) => clip.kind === "audio");
  const audio = partners.length
    ? partners
    : members.filter((clip) => clip.hasAudio);
  return { clip, members, audio };
}
