import type { RippleCut } from "./schema";
import { rateLabel } from "../projectFormat";
import { activeVersion, mediaVersions } from "./versions";
import { audioGainToText } from "@hyperframes/core/audio-gain";
import { mediaName } from "../media";
import { closableGaps, gapAt, toFrames } from "./apply";
import { SPEED_PRESETS } from "./speed";
import { firstTextLine, isAudioKind } from "./schema";
import type { Clip, ClipChanges, Command, Timeline } from "./schema";
import { adjustmentScale, GRADE_PRESETS } from "./grade";
import type { GradeEdit } from "./grade";
import { audioTrackRoleLabels } from "./tracks";
import { formatTimecode } from "./timecode";
import { TRANSITION_NAMES } from "./transition";
import { sceneName } from "./scene";
import {
  BLEND_MODES,
  ElementStyleSchema,
  cornersCss,
  styleDeclarations,
} from "./elementStyle";
import type { StyleField } from "./elementStyle";
import { MASK_SHAPES } from "./mask";
import { withArticle } from "../article";

/** How a summary names each style field, in the inspector's words. */
const STYLE_NAMES = new Map<string, string>(
  Object.entries({
    fontFamily: "font",
    fontSize: "font size",
    fontWeight: "font weight",
    italic: "italic",
    letterSpacing: "tracking",
    lineHeight: "leading",
    color: "text colour",
    textAlign: "text alignment",
    textTransform: "case",
    stroke: "stroke",
    fill: "fill",
    border: "border",
    borderRadius: "corner radius",
    shadow: "shadow",
    blur: "blur",
    width: "width",
    height: "height",
    objectFit: "fit",
    blend: "blend mode",
    mask: "mask",
  } satisfies Record<StyleField, string>),
);

type LabelMode = "past" | "done" | "pending" | "history";

/** What a grade edit changes, in the inspector's words, as setClip and setLook name it. */
function gradeParts(
  { preset, adjust, details, lut, intensity, ...stages }: GradeEdit,
  mode: LabelMode,
) {
  const parts = [
    ...(preset === undefined
      ? []
      : [
          `Apply ${GRADE_PRESETS.find(({ id }) => id === preset)!.label} preset`,
        ]),
    ...Object.entries(adjust ?? {}).map(([control, value]) => {
      if (!value) return `Reset ${control}`;
      const shown =
        mode === "history" ? adjustmentScale(control).shown(value) : value;
      return `Set ${control} to ${shown}`;
    }),
    ...Object.entries(details ?? {}).map(
      ([control, value]) =>
        `Set ${control.replace(/([A-Z])/g, " $1").toLowerCase()} to ${formatPercent(value)}`,
    ),
    ...Object.entries({
      wheels: "colour wheels",
      curves: "curves",
      hueCurves: "hue curves",
      secondaries: "secondaries",
    } as const).flatMap(([stage, name]) =>
      stages[stage as keyof typeof stages] === undefined ? [] : [`Set ${name}`],
    ),
    ...(lut === undefined
      ? []
      : [
          lut === null
            ? `${mode === "pending" ? "Remove" : "Removed"} look LUT`
            : `Set look LUT to ${mediaName(lut.src)}`,
        ]),
    ...(intensity === undefined
      ? []
      : [`Set grade intensity to ${formatPercent(intensity)}`]),
  ];
  return parts.length > 3 ? [`Set ${parts.length} grade controls`] : parts;
}

/** What the editor calls each region effect. */
export const REGION_NAMES = {
  zoom: "Zoom",
  blur: "Blur",
  highlight: "Highlight",
} as const;

/** An id or file name in plain words: "lower-third" is "Lower third". */
export const plainWords = (text: string) =>
  text
    .replaceAll(/[-_]+/g, " ")
    .trim()
    .replace(/^./, (letter) => letter.toUpperCase());

/** What a clip's file is called: a scene in plain words, other media by file name. */
export const sourceName = (src: string) => {
  const file = mediaName(src);
  return (
    (/\.html?$/i.test(file) &&
      plainWords(file.slice(0, file.lastIndexOf(".")))) ||
    file
  );
};

/**
 * A clip's name as the timeline shows it. A title without a label goes by its first line, and an
 * adjustment layer by its effect when it has one.
 */
export function clipName(
  clip: Pick<Clip, "id" | "label" | "src" | "title" | "textPreview"> &
    Partial<Pick<Clip, "region" | "adjustment">>,
) {
  const { label, src } = clip;
  if (label !== null) return label;
  if (src !== null) return sourceName(src);
  return (
    (clip.title && clip.textPreview) ||
    (clip.adjustment &&
      (clip.region ? REGION_NAMES[clip.region.effect] : "Adjustment layer")) ||
    clip.id
  );
}

/** Percentages keep every digit the engine stores (six decimals of the fraction). */
export const formatPercent = (value: number) =>
  `${Number((value * 100).toFixed(4))}%`;

const inPlaces = (tracks: readonly { name: string; count: number }[]) =>
  tracks
    .map(
      ({ name, count }) =>
        `${name} in ${count} ${count === 1 ? "place" : "places"}`,
    )
    .join(", ");

export function rippleCutSuffix(cuts: readonly RippleCut[] = []) {
  return cuts.length ? `, also cut ${inPlaces(cuts)}` : "";
}

/** Tracks where putting time back left empty frames between clips. */
export function rippleGapSuffix(
  gaps: readonly { name: string; count: number }[] = [],
) {
  return gaps.length ? `, left a gap on ${inPlaces(gaps)}` : "";
}

/** An agent's own words for its edit follow the factual summary in its history label. */
export const agentLabelSuffix = (label: string) => `; Agent label: "${label}"`;

/** Splits a history label into its factual summary and the agent's own words, if it gave any. */
export function agentLabelOf(label: string) {
  const match = label.match(/; Agent label: "([\s\S]*)"$/);
  return match
    ? { summary: label.slice(0, match.index), words: match[1]! }
    : null;
}

/** A history label as people read it: the agent's own words when it gave them. */
export const shownLabel = (label: string) =>
  agentLabelOf(label)?.words ?? label;

export const EDIT_LABEL_LIMIT = 120;

const truncate = (text: string, length: number) =>
  Array.from(text).slice(0, length).join("");

/** Text cut to a length that ends in an ellipsis only when something was cut. */
const shorten = (text: string, length: number) => {
  const cut = truncate(text, length);
  return cut === text ? text : `${cut.trimEnd()}…`;
};

/** Deduplicates command sentences and caps saved labels without splitting a code point. */
export function joinEditLabels(labels: string[], fallback: string) {
  return (
    truncate(
      [...new Set(labels)].filter(Boolean).join("; "),
      EDIT_LABEL_LIMIT,
    ) || fallback
  );
}

/**
 * A command that says nothing the rest of its batch does not, so it goes unnamed: clearing the
 * marks after a range delete, or making the track a clip lands on.
 */
export const ridesAlong = (command: Command, commands: readonly Command[]) =>
  command.type === "setRange"
    ? commands.some((other) => other.type !== "setRange")
    : command.type === "setTrack" &&
      command.kind !== undefined &&
      Object.values(command).filter((value) => value !== undefined).length ===
        3 &&
      commands.some(
        (other) =>
          other.type === "insert" &&
          (other.track === command.index ||
            other.linkedAudio?.track === command.index),
      );

/**
 * Command sentences shared by history, the inspector, review and agent approvals. `past` reads
 * beside the clip it changed, `history` uses Inspector units for basic colour, `done` names the
 * clip so it reads anywhere, `pending` asks.
 */
export function editLabel(
  commands: Command[],
  timeline: Timeline | undefined,
  fallback: string,
  tense: LabelMode = "past",
  /** The composition's size, which names a scene as it lays out there. */
  frame?: { width: number; height: number },
): string {
  const pending = tense === "pending";
  const named = tense === "done" || pending;
  const enableVerb = (enabled: boolean) => {
    if (enabled) return pending ? "Enable" : "Enabled";
    return pending ? "Disable" : "Disabled";
  };
  const time = (frame: number) =>
    timeline ? formatTimecode(frame, timeline.fps) : `frame ${frame}`;
  const clips = timeline?.clips ?? [];
  const target = (ids: readonly string[]) => {
    if (!ids.length) return "auto-selected clips";
    const name = (id: string) => {
      const clip = clips.find((clip) => clip.id === id);
      return clip
        ? (clip.label ??
            (clip.src === null ? undefined : sourceName(clip.src)) ??
            ((clip.title && clip.textPreview) ||
              (clip.adjustment && clipName(clip)) ||
              withArticle(
                `${clip.kind === "element" ? "text" : clip.kind} clip`,
              )))
        : "a clip";
    };
    return ids.length > 2
      ? `${name(ids[0]!)} and ${ids.length - 1} more clips`
      : ids.map(name).join(" and ");
  };
  /** A length as people say it: tenths of a second when exact or past ten seconds, or frames. */
  const span = (frames: number) => {
    const seconds = timeline
      ? (frames * timeline.fps.den) / timeline.fps.num
      : 0;
    return seconds >= 10 ||
      (seconds >= 1 && Number.isInteger(Number((seconds * 10).toFixed(6))))
      ? `${Number(seconds.toFixed(1))} s`
      : `${frames} ${frames === 1 ? "frame" : "frames"}`;
  };
  const trackName = (index: number) => {
    const track = timeline?.tracks.find((track) => track.index === index);
    if (!track || !timeline) return `track ${index}`;
    return (
      track.name ??
      `${track.kind === "audio" ? "A" : "V"}${timeline.tracks.filter((item) => item.kind === track.kind && item.index <= index).length}`
    );
  };
  const labels = commands
    .filter(
      (command) =>
        (pending && command.type === "setTrack") ||
        !ridesAlong(command, commands),
    )
    .map((command) => {
      switch (command.type) {
        case "move": {
          const parts: string[] = [];
          if (command.by)
            parts.push(
              `${Math.abs(command.by)} ${Math.abs(command.by) === 1 ? "frame" : "frames"} ${command.by > 0 ? "right" : "left"}`,
            );
          if (command.trackBy) {
            const clip = clips.find(
              (item) =>
                item.id === (command.trackClipIds ?? command.clipIds)[0],
            );
            const up =
              command.trackBy > 0 !==
              (clip !== undefined && isAudioKind(clip.kind));
            parts.push(
              `${Math.abs(command.trackBy)} ${Math.abs(command.trackBy) === 1 ? "track" : "tracks"} ${up ? "up" : "down"}${clip ? ` to ${trackName(clip.track + command.trackBy)}` : ""}`,
            );
          }
          if (pending) {
            const clip =
              command.clipIds.length === 1
                ? clips.find((clip) => clip.id === command.clipIds[0])
                : undefined;
            if (clip && command.by && clip.start + command.by >= 0)
              parts[0] = `to ${time(clip.start + command.by)}`;
            return `Move ${target(command.clipIds)}${parts.length ? ` ${parts.join(" and ")}` : ""}`;
          }
          return `Moved ${named ? `${target(command.clipIds)} ` : ""}${parts.join(" and ")}`;
        }
        case "trim": {
          const clip = clips.find((clip) => clip.id === command.clipId);
          if (tense === "done" && clip) {
            const grew =
              command.edge === "end"
                ? command.to - clip.start - clip.duration
                : clip.start - command.to;
            return `${grew > 0 ? "Extended" : "Shortened"} ${target([clip.id])} by ${span(Math.abs(grew))}${command.edge === "start" ? " at its start" : ""}${command.ripple ? ", with ripple" : ""}`;
          }
          if (command.to < 0) {
            // A ripple can reveal source before frame zero while the clip stays put.
            const amount = clip ? ` by ${span(clip.start - command.to)}` : "";
            return `${pending ? "Extend" : "Extended"} start${named ? ` of ${target([command.clipId])}` : ""}${amount} with ripple`;
          }
          return pending
            ? `${command.ripple ? "Ripple trim" : "Trim"} ${command.edge} of ${target([command.clipId])} to ${time(command.to)}`
            : `${command.ripple ? "Ripple trimmed" : "Trimmed"} ${command.edge}${named ? ` of ${target([command.clipId])}` : ""} to ${time(command.to)}`;
        }
        case "trimPlayhead":
          return `${pending ? "Trim" : "Trimmed"} the ${command.edge} of ${target(command.clipIds)} to ${time(command.at)}${command.ripple ? ", with ripple" : ""}`;
        case "roll":
          return `${pending ? "Roll" : "Rolled"} the cut${named ? ` between ${target([command.from, command.to])}` : ""} by ${span(Math.abs(command.by))} ${command.by < 0 ? "left" : "right"}`;
        case "swap":
          return `${pending ? "Swap" : "Swapped"} ${named ? target([command.from, command.to]) : "adjacent clips"}`;
        case "split":
          return `Split${named ? ` ${target(command.clipIds ?? [])}` : ""} at ${time(command.at)}`;
        case "remove":
          return pending
            ? `${command.ripple ? "Ripple delete" : "Lift"} ${target(command.clipIds)}`
            : `${command.ripple ? "Ripple deleted" : "Lifted"} ${named ? target(command.clipIds) : "clips"}`;
        case "removeRange":
          return pending
            ? `${command.ripple ? "Ripple delete" : "Lift"} ${time(command.from)} to ${time(command.to)}`
            : `${command.ripple ? "Ripple deleted" : "Lifted"} ${span(command.to - command.from)} at ${time(command.from)}`;
        case "removeRanges": {
          const { length } = command.ranges;
          const ranges = `${length} range${length === 1 ? "" : "s"}`;
          return `${command.ripple ? (pending ? "Ripple delete" : "Ripple deleted") : pending ? "Lift" : "Lifted"} ${ranges}`;
        }
        case "freeze":
          if (command.mode === "replace")
            return `${pending ? "Hold" : "Held"} ${named ? target([command.clipId]) : "the clip"} on the frame at ${time(command.at)}`;
          return `${pending ? "Freeze" : "Froze"} ${named ? target([command.clipId]) : "frame"} at ${time(command.at)}`;
        case "join":
          return `${pending ? "Join" : "Joined"} ${named ? target([command.from, command.to]) : "clips"} at ${time(clips.find((clip) => clip.id === command.to)?.start ?? 0)}`;
        case "closeGap": {
          const gap = timeline && gapAt(timeline, command.track, command.at);
          return `${pending ? "Close" : "Closed"} ${gap ? `the ${span(gap.to - gap.from)} gap` : "the gap"} on ${trackName(command.track)}${gap ? ` at ${time(gap.from)}` : ""}`;
        }
        case "closeGaps": {
          if (pending || !timeline)
            return pending ? "Close all gaps" : "Closed all gaps";
          const { length } = closableGaps(timeline).ranges;
          return `Closed ${length} gap${length === 1 ? "" : "s"}`;
        }
        case "slip":
        case "slipClips": {
          const ids =
            command.type === "slip" ? [command.clipId] : command.clipIds;
          const source = ids.length === 1 ? "its source" : "their sources";
          const alone =
            ids.length === 1
              ? ", without its linked clips"
              : ", without their linked clips";
          return `${pending ? "Slip" : "Slipped"}${named ? ` ${target(ids)}` : ""} ${span(Math.abs(command.by))} ${command.by > 0 ? "later" : "earlier"} in ${source}${command.linked ? "" : alone}`;
        }
        case "slide":
          return `${pending ? "Slide" : "Slid"}${named ? ` ${target(command.clipIds)}` : ""} ${span(Math.abs(command.by))} ${command.by > 0 ? "right" : "left"} between ${command.clipIds.length > 1 ? "their" : "its"} neighbours`;
        case "link":
          return `${pending ? "Link" : "Linked"} ${target(command.clipIds)}`;
        case "unlink":
          return `${pending ? "Unlink" : "Unlinked"} ${target(command.clipIds)}`;
        case "paste":
          return `${pending ? "Paste" : "Pasted"} clips${pending || command.mode === "insert" ? ` with ${command.mode}` : ""} at ${time(command.at)}`;
        case "insert": {
          const name =
            command.clip.kind === "title"
              ? `title "${firstTextLine(command.clip.text)}"`
              : command.clip.kind === "adjustment"
                ? (command.clip.label ??
                  (command.clip.region
                    ? `${REGION_NAMES[command.clip.region.effect].toLowerCase()} layer`
                    : "adjustment layer"))
                : (command.clip.label ??
                  sourceName(command.clip.src) ??
                  command.clip.kind);
          if (pending && command.mode === "overwrite") {
            const tracks = [trackName(command.track)];
            if (command.linkedAudio?.track !== undefined)
              tracks.push(trackName(command.linkedAudio.track));
            const { duration } = command.clip;
            return `Overwrite ${tracks.join(" and ")} from ${time(command.at)}${duration === undefined ? "" : ` to ${time(command.at + duration)}`} with ${name}`;
          }
          return pending
            ? `Add ${name} at ${time(command.at)}${command.mode !== "place" ? ` with ${command.mode}` : ""}`
            : `Added ${named || command.clip.kind === "adjustment" ? name : command.clip.kind} at ${time(command.at)}`;
        }
        case "setClipsEnabled": {
          const count = new Set(command.clipIds).size;
          const verb = enableVerb(command.enabled);
          if (count > 1) return `${verb} ${count} clips`;
          return `${verb} ${named ? target([command.clipIds[0]!]) : "clip"}`;
        }
        case "setClips":
        case "setClip": {
          const changes: ClipChanges = command;
          const ids =
            command.type === "setClip"
              ? [command.clipId]
              : [...new Set(command.clipIds)];
          const parts: string[] = [];
          const reset =
            changes.x === null &&
            changes.y === null &&
            changes.scale === null &&
            changes.rotation === null &&
            changes.crop === null;
          if (reset) parts.push("Reset transform");
          else if (changes.x === null && changes.y === null)
            parts.push("Reset position");
          else
            for (const axis of ["x", "y"] as const) {
              const value = changes[axis];
              if (value === undefined) continue;
              if (value === null) {
                parts.push(`Reset position ${axis.toUpperCase()}`);
                continue;
              }
              if (ids.length > 1) {
                parts.push(`Set position ${axis.toUpperCase()} to ${value} px`);
                continue;
              }
              const before =
                clips.find((clip) => clip.id === ids[0])?.[axis] ?? 0;
              const delta = Number((value - before).toFixed(6));
              if (delta)
                parts.push(
                  `${pending ? "Move" : "Moved"} ${Math.abs(delta)} px ${axis === "x" ? (delta > 0 ? "right" : "left") : delta > 0 ? "down" : "up"}`,
                );
            }
          const scale = [
            changes.scaleX ?? changes.scale,
            changes.scaleY ?? changes.scale,
          ];
          if (
            !reset &&
            (changes.scale !== undefined ||
              changes.scaleX !== undefined ||
              changes.scaleY !== undefined)
          )
            parts.push(
              scale.every((value) => value === null || value === 1)
                ? "Reset scale"
                : scale[0] !== undefined && scale[0] === scale[1]
                  ? `Set scale to ${formatPercent(scale[0] ?? 1)}`
                  : (["X", "Y"] as const)
                      .flatMap((axis, index) =>
                        scale[index] === undefined
                          ? []
                          : [
                              `Set scale ${axis} to ${formatPercent(scale[index] ?? 1)}`,
                            ],
                      )
                      .join("; "),
            );
          if (!reset && changes.rotation !== undefined)
            parts.push(
              changes.rotation
                ? `Set rotation to ${changes.rotation}°`
                : "Reset rotation",
            );
          if (!reset && changes.crop !== undefined)
            parts.push(
              changes.crop === null
                ? "Reset crop"
                : `Set crop ${(["left", "right", "top", "bottom"] as const)
                    .flatMap((edge) =>
                      changes.crop?.[edge] === undefined
                        ? []
                        : [`${edge} to ${changes.crop[edge]} px`],
                    )
                    .join(", ")}`,
            );
          if (changes.text !== undefined) {
            const words = changes.text.replaceAll("\n", " ");
            parts.push(`Set text to “${shorten(words, 40)}”`);
          }
          if (changes.title !== undefined) {
            const { in: entrance, out: exit, ...look } = changes.title;
            const names = {
              position: "position",
              font: "font",
              size: "size",
              weight: "weight",
              color: "colour",
              align: "alignment",
              plate: "plate",
            } as const;
            for (const [field, name] of Object.entries(names) as [
              keyof typeof names,
              string,
            ][]) {
              const value = look[field];
              if (value === undefined) continue;
              parts.push(
                value === null
                  ? field === "plate"
                    ? `${pending ? "Remove" : "Removed"} title plate`
                    : "Set title font to the composition's font"
                  : `Set title ${name} to ${value}${field === "size" ? " px" : ""}`,
              );
            }
            const { italic, radius, shadow, stroke } = look;
            if (italic !== undefined)
              parts.push(`Set title italic to ${italic ? "on" : "off"}`);
            if (radius !== undefined)
              parts.push(
                radius === null
                  ? "Reset title corner radius"
                  : `Set title corner radius to ${cornersCss(radius)}`,
              );
            if (shadow !== undefined)
              parts.push(
                shadow === null
                  ? `${pending ? "Remove" : "Removed"} title shadow`
                  : `Set title shadow to ${shadow.color}, ${shadow.blur} px blur`,
              );
            if (stroke !== undefined)
              parts.push(
                stroke === null
                  ? `${pending ? "Remove" : "Removed"} title stroke`
                  : `Set title stroke to ${stroke.color}, ${stroke.width} px`,
              );
            for (const [name, motion] of [
              ["entrance", entrance],
              ["exit", exit],
            ] as const) {
              if (!motion) continue;
              const length =
                motion.frames === undefined ? [] : [time(motion.frames)];
              parts.push(
                `Set title ${name} to ${[...(motion.preset ? [motion.preset] : []), ...length].join(", ")}`,
              );
            }
          }
          if (changes.style !== undefined) {
            const fields = Object.entries(changes.style);
            if (fields.length > 3)
              parts.push(
                fields.every(([, value]) => value === null)
                  ? "Reset style"
                  : `Set ${fields.length} style properties`,
              );
            else
              for (const [field, value] of fields) {
                const name = STYLE_NAMES.get(field);
                if (field === "blend" && changes.style.blend) {
                  parts.push(
                    `Set ${name} to ${BLEND_MODES[changes.style.blend].label}`,
                  );
                  continue;
                }
                if (field === "mask" && changes.style.mask) {
                  parts.push(
                    `Set ${name} to ${MASK_SHAPES[changes.style.mask.shape].toLowerCase()}`,
                  );
                  continue;
                }
                const { fill } = changes.style;
                const line =
                  field === "stroke" || field === "border"
                    ? changes.style[field]
                    : null;
                const drawn =
                  field === "fill" && typeof fill === "object" ? fill : null;
                const written =
                  value !== null &&
                  (line
                    ? `${line.color}, ${line.width} px`
                    : drawn && !("from" in drawn)
                      ? "src" in drawn
                        ? mediaName(drawn.src)
                        : `a ${drawn.type} gradient of ${drawn.stops.length} colours`
                      : typeof value === "boolean"
                        ? value
                          ? "on"
                          : "off"
                        : Object.values(
                            styleDeclarations(
                              ElementStyleSchema.parse({ [field]: value }),
                            ),
                          ).find((declaration) => declaration !== null));
                parts.push(
                  written ? `Set ${name} to ${written}` : `Reset ${name}`,
                );
              }
          }
          if (changes.grade === null)
            parts.push(`${pending ? "Remove" : "Removed"} grade`);
          else if (changes.grade)
            parts.push(...gradeParts(changes.grade, tense));
          if (changes.opacity !== undefined)
            parts.push(
              `Set opacity to ${changes.opacity === null ? "Auto" : formatPercent(changes.opacity)}`,
            );
          if (changes.label !== undefined)
            parts.push(
              changes.label === null
                ? `${pending ? "Clear" : "Cleared"} clip name`
                : `${pending ? "Rename" : "Renamed"} to ${changes.label}`,
            );
          if (changes.volume !== undefined)
            parts.push(
              changes.volume === 0
                ? `${pending ? "Silence" : "Silenced"} clip`
                : `Set gain to ${audioGainToText(changes.volume ?? 1)}`,
            );
          if (changes.fadeIn !== undefined)
            parts.push(`Set fade in to ${time(changes.fadeIn)}`);
          if (changes.fadeOut !== undefined)
            parts.push(`Set fade out to ${time(changes.fadeOut)}`);
          if (changes.enabled !== undefined)
            parts.push(`${enableVerb(changes.enabled)} clip`);
          if (changes.audioMuted !== undefined)
            parts.push(
              `${changes.audioMuted ? (pending ? "Mute" : "Muted") : pending ? "Unmute" : "Unmuted"} clip audio`,
            );
          const details: string[] = [];
          if (changes.keyframes !== undefined)
            details.push(
              changes.keyframes === null
                ? `${pending ? "Clear" : "Cleared"} keyframes`
                : `${pending ? "Replace" : "Replaced"} keyframes`,
            );
          if (changes.region !== undefined) {
            const effect =
              changes.region?.effect ??
              (ids.length === 1
                ? (clips.find(({ id }) => id === ids[0])?.region?.effect ??
                  "zoom")
                : null);
            const name = effect ? REGION_NAMES[effect].toLowerCase() : "region";
            details.push(
              changes.region === null
                ? `${pending ? "Remove" : "Removed"} ${name}`
                : `Set ${name}`,
            );
          }
          if (changes.background !== undefined) {
            const mode = changes.background ? changes.background.mode : "keep";
            details.push(
              mode === undefined
                ? `${pending ? "Change" : "Changed"} background edge`
                : mode === "remove"
                  ? `${pending ? "Remove" : "Removed"} background`
                  : `${pending ? "Keep" : "Kept"} background`,
            );
          }
          if (changes.fx !== undefined)
            details.push(
              changes.fx.length
                ? `${pending ? "Change" : "Changed"} audio effects`
                : `${pending ? "Remove" : "Removed"} audio effects`,
            );
          if (changes.carve !== undefined)
            details.push(`${pending ? "Carve" : "Carved"} under voices`);
          if (changes.automation !== undefined)
            details.push(
              changes.automation === null
                ? `${pending ? "Clear" : "Cleared"} audio automation`
                : `${pending ? "Edit" : "Edited"} volume automation`,
            );
          // The app names these edits itself, down to the effect.
          if (tense !== "history" || parts.length) parts.push(...details);
          if (!named && ids.length > 1 && parts.length)
            return `${parts.join("; ")} on ${ids.length} clips`;
          return `${parts.join("; ") || (pending ? fallback : "")}${named && (pending || parts.length) ? ` for ${target(ids)}` : ""}`;
        }
        case "recordMove":
          return `${pending ? "Record" : "Recorded"} a move${named ? ` on ${target([command.clipId])}` : ""}`;
        case "setKeyframes":
          return `Set ${command.points.length} ${command.property} keyframes${named ? ` on ${target([command.clipId])}` : ""}`;
        case "removeKeyframes":
          return `${pending ? "Remove" : "Removed"} ${command.frames.length} ${command.property} keyframes${named ? ` on ${target([command.clipId])}` : ""}`;
        case "moveKeyframes":
          return `${pending ? "Move" : "Moved"} ${command.frames.length} ${command.property} keyframes ${span(Math.abs(command.by))} ${command.by < 0 ? "earlier" : "later"}${named ? ` on ${target([command.clipId])}` : ""}`;
        case "setKeyframe":
        case "removeKeyframe":
        case "moveKeyframe": {
          const clip = clips.find((clip) => clip.id === command.clipId);
          const at = (frame: number) => time((clip?.start ?? 0) + frame);
          const existing = clip?.keyframes?.[command.property]?.some(
            (keyframe) => keyframe.frame === command.frame,
          );
          const what = `${command.property} keyframe`;
          const sentence =
            command.type === "removeKeyframe"
              ? `${pending ? "Remove" : "Removed"} the ${what} at ${at(command.frame)}`
              : command.type === "moveKeyframe"
                ? `${pending ? "Move" : "Moved"} the ${what} to ${at(command.to)}`
                : existing
                  ? `${pending ? "Change" : "Changed"} the ${what} at ${at(command.frame)}`
                  : `${pending ? "Add" : "Added"} ${command.property === "opacity" ? "an" : "a"} ${what} at ${at(command.frame)}`;
          return `${sentence}${named ? ` on ${target([command.clipId])}` : ""}`;
        }
        case "setTransitions": {
          const fades = command.fades.reduce(
            (count, { fadeIn, fadeOut }) =>
              count + (fadeIn ? 1 : 0) + (fadeOut ? 1 : 0),
            0,
          );
          const parts = [
            command.cuts.length &&
              `${command.cuts.length} ${command.cuts.length === 1 ? "transition" : "transitions"}`,
            fades && `${fades} ${fades === 1 ? "fade" : "fades"}`,
          ].filter(Boolean);
          return `${pending ? "Add" : "Added"} ${parts.join(" and ")}`;
        }
        case "setTransition": {
          const cut = named
            ? ` between ${target([command.from, command.to])}`
            : "";
          const { transition } = command;
          if (!transition)
            return `${pending ? "Remove" : "Removed"} the transition${cut}`;
          const existing = clips.find(
            (clip) => clip.id === command.to,
          )?.transitionIn;
          const what = `${span(transition.duration)} ${TRANSITION_NAMES[transition.kind].toLowerCase()}`;
          return existing
            ? `${pending ? "Change" : "Changed"} the transition${cut} to ${what}`
            : `${pending ? "Add" : "Added"} ${what}${cut}`;
        }
        case "setPlaybackRate":
          return `Set speed to ${formatPercent(command.playbackRate)} for ${target(command.clipIds)}`;
        case "setTiming": {
          const parts: string[] = [];
          if (command.playbackRate !== undefined)
            parts.push(`Set speed to ${formatPercent(command.playbackRate)}`);
          if (command.mediaStart !== undefined)
            parts.push(
              `Set source in to ${timeline ? time(toFrames(command.mediaStart, timeline.fps)) : `${command.mediaStart}s`}`,
            );
          return `${parts.join("; ") || (pending ? fallback : "")}${named && (pending || parts.length) ? ` for ${target([command.clipId])}` : ""}`;
        }
        case "setSpeed": {
          const preset = SPEED_PRESETS.find(({ id }) => id === command.preset);
          const what = preset
            ? `${pending ? "Apply" : "Applied"} ${preset.label}`
            : command.points
              ? `Set ${command.points.length} speed ${command.points.length === 1 ? "point" : "points"}`
              : command.speed === 1
                ? `${pending ? "Reset" : "Reset"} speed`
                : `Set speed to ${formatPercent(command.speed!)}`;
          return `${what}${named ? ` for ${target([command.clipId])}` : ""}`;
        }
        case "setTrack": {
          const creating =
            timeline !== undefined &&
            !timeline.tracks.some((track) => track.index === command.index);
          if (creating && !pending)
            return `Added ${command.kind ?? "video"} track`;
          const parts: string[] = [];
          if (command.name !== undefined)
            parts.push(
              command.name === null
                ? `${pending ? "Clear" : "Cleared"} track name`
                : `${pending ? "Rename" : "Renamed"} track to ${command.name}`,
            );
          if (command.role !== undefined)
            parts.push(
              command.role === null
                ? `${pending ? "Clear" : "Cleared"} track role`
                : `Set track role to ${audioTrackRoleLabels[command.role]}`,
            );
          if (command.locked !== undefined)
            parts.push(
              command.locked
                ? `${pending ? "Lock" : "Locked"} track`
                : `${pending ? "Unlock" : "Unlocked"} track`,
            );
          if (command.enabled !== undefined)
            parts.push(
              command.enabled
                ? `${pending ? "Enable" : "Enabled"} track`
                : `${pending ? "Disable" : "Disabled"} track`,
            );
          if (command.autoSelect !== undefined)
            parts.push(
              command.autoSelect
                ? `${pending ? "Enable" : "Enabled"} track auto-select`
                : `${pending ? "Disable" : "Disabled"} track auto-select`,
            );
          if (command.syncLock !== undefined)
            parts.push(
              `${pending ? "Turn" : "Turned"} sync lock ${command.syncLock ? "on" : "off"}`,
            );
          if (command.muted !== undefined)
            parts.push(
              command.muted
                ? `${pending ? "Mute" : "Muted"} track`
                : `${pending ? "Unmute" : "Unmuted"} track`,
            );
          if (command.solo !== undefined)
            parts.push(
              command.solo
                ? `${pending ? "Solo" : "Soloed"} track`
                : `${pending ? "Unsolo" : "Unsoloed"} track`,
            );
          if (command.volume !== undefined)
            parts.push(
              `Set ${trackName(command.index)} gain to ${audioGainToText(command.volume)}`,
            );
          if (command.fx !== undefined && (tense !== "history" || parts.length))
            parts.push(
              `${command.fx.length ? (pending ? "Change" : "Changed") : pending ? "Remove" : "Removed"} ${trackName(command.index)} effects`,
            );
          if (creating)
            return [
              `Add ${command.kind ?? "video"} track ${command.index}`,
              ...parts,
            ].join("; ");
          return (
            (parts.join("; ") || fallback) +
            (named &&
            command.volume === undefined &&
            command.fx === undefined &&
            trackName(command.index)
              ? `${parts.length === 1 && (command.syncLock !== undefined || command.role !== undefined) ? " on" : ""} ${trackName(command.index)}`
              : "")
          );
        }
        case "routeAudioGroup": {
          const { group } = command;
          const name =
            typeof group === "string"
              ? (timeline?.authoredAudioGroups?.find(({ id }) => id === group)
                  ?.label ?? group)
              : group?.label;
          return name
            ? `Route audio to ${name}`
            : "Return audio to track mixing";
        }
        case "setAudioGroup":
        case "removeAudioGroup": {
          const group = timeline?.authoredAudioGroups?.find(({ id }) =>
            command.type === "removeAudioGroup" || command.group !== undefined
              ? id === command.group
              : id ===
                timeline.clips.find((clip) => clip.id === command.clipId)
                  ?.authoredAudioGroupId,
          );
          const name = group ? (group.label ?? group.id) : "bus";
          if (command.type === "removeAudioGroup")
            return `${pending ? "Delete" : "Deleted"} ${name}`;
          return [
            command.label !== undefined &&
              `${pending ? "Rename" : "Renamed"} ${name} to ${command.label}`,
            command.volume !== undefined &&
              `Set ${name} gain to ${audioGainToText(command.volume)}`,
            command.muted !== undefined &&
              `${command.muted ? (pending ? "Mute" : "Muted") : pending ? "Unmute" : "Unmuted"} ${name}`,
            command.solo !== undefined &&
              `${command.solo ? (pending ? "Solo" : "Soloed") : pending ? "Unsolo" : "Unsoloed"} ${name}`,
            command.fx !== undefined &&
              `${pending ? "Change" : "Changed"} ${name} effects`,
            command.automation !== undefined &&
              `${pending ? "Clear" : "Cleared"} ${name} automation`,
          ]
            .filter(Boolean)
            .join("; ");
        }
        case "setLook": {
          if (command.grade === null)
            return `${pending ? "Remove" : "Removed"} the look`;
          const parts = gradeParts(command.grade, tense);
          return parts.length
            ? `${parts.join("; ")} for the look`
            : `${pending ? "Change" : "Changed"} the look`;
        }
        case "setMotionBlur":
          return command.motionBlur === "off"
            ? `${pending ? "Turn" : "Turned"} off motion blur`
            : `Set motion blur to ${command.motionBlur}`;
        case "pasteGrade":
          return `${pending ? "Paste" : "Pasted"} grade on ${target(command.clipIds)}`;
        case "setSourceGrade": {
          const file = mediaName(command.src);
          if (command.grade === null)
            return `${pending ? "Remove" : "Removed"} the source grade for ${file}`;
          const parts = gradeParts(command.grade, tense);
          return parts.length
            ? `${parts.join("; ")} in the source grade for ${file}`
            : `${pending ? "Change" : "Changed"} the source grade for ${file}`;
        }
        case "setMaster":
          return [
            command.volume !== undefined &&
              `Set Main gain to ${audioGainToText(command.volume)}`,
            command.fx !== undefined &&
              `${pending ? "Change" : "Changed"} Main effects`,
          ]
            .filter(Boolean)
            .join("; ");
        case "removeTrack":
          return pending
            ? `Remove empty ${trackName(command.index)}`
            : `Removed empty ${named ? trackName(command.index) : "track"}`;
        case "setMarker": {
          if (!pending)
            return command.frame === undefined
              ? "Edited marker"
              : `Set marker at ${time(command.frame)}`;
          const marker = timeline?.markers.find(
            (marker) => marker.id === command.id,
          );
          const adding = timeline ? !marker : command.id === undefined;
          const name = adding ? command.name : marker?.name;
          const parts: string[] = [];
          if (!adding && command.name !== undefined)
            parts.push(`name to "${command.name}"`);
          if (!adding && command.frame !== undefined)
            parts.push(`position to ${time(command.frame)}`);
          if (command.note !== undefined) {
            const note = command.note.replace(/\s+/g, " ").trim();
            parts.push(note ? `note to "${shorten(note, 80)}"` : "clear note");
          }
          if (command.duration !== undefined)
            parts.push(`duration to ${time(command.duration)}`);
          if (command.color !== undefined)
            parts.push(`color to ${command.color}`);
          return `${adding ? "Add" : marker ? "Update" : "Set"} marker${name ? ` "${name}"` : ""}${adding && command.frame !== undefined ? ` at ${time(command.frame)}` : ""}${parts.length ? `: ${parts.join("; ")}` : ""}`;
        }
        case "removeMarker": {
          const marker = timeline?.markers.find(
            (marker) => marker.id === command.id,
          );
          return pending
            ? `Remove marker${marker?.name ? ` "${marker.name}"` : ""}`
            : "Removed marker";
        }
        case "addVersion":
          return `${pending ? "Add" : "Added"} a version${named ? ` to ${target([command.clipId])}` : ""}`;
        case "renameVersion":
          return `${pending ? "Rename" : "Renamed"} a version${named ? ` on ${target([command.clipId])}` : ""} to ${command.name}`;
        case "setVersions":
          return `${pending ? "Give" : "Gave"}${named ? ` ${target([command.clipId])}` : ""} ${command.versions.length} versions, showing "${command.versions[command.active]?.name ?? "the first"}"`;
        case "setVersion":
        case "keepVersion": {
          const clip = clips.find((clip) => clip.id === command.clipId);
          const index = command.version ?? (clip && activeVersion(clip));
          const name =
            index === undefined ? undefined : clip?.versions?.[index]?.name;
          if (clip && mediaVersions(clip.kind) && name)
            return `${command.type === "setVersion" ? (pending ? "Show" : "Showed") : pending ? "Keep" : "Kept"} ${name}${named ? ` on ${target([command.clipId])}` : ""}`;
          const version =
            name === undefined ? "a version" : `version "${name}"`;
          if (command.type === "setVersion")
            return `${pending ? "Show" : "Showed"} ${version}${named ? ` of ${target([command.clipId])}` : ""}`;
          return `${pending ? "Keep" : "Kept"} ${version}${named ? ` of ${target([command.clipId])}` : ""} and ${pending ? "drop" : "dropped"} the others`;
        }
        case "setFormat":
          return `${pending ? "Change" : "Changed"} project format to ${command.width} × ${command.height}, ${rateLabel(command.fps)} fps`;
        case "setRange":
          return pending
            ? [
                command.in !== undefined &&
                  (command.in === null
                    ? "Clear In"
                    : `Set In to ${time(command.in)}`),
                command.out !== undefined &&
                  (command.out === null
                    ? "Clear Out"
                    : `Set Out to ${time(command.out)}`),
              ]
                .filter(Boolean)
                .join("; ") || "Change In/Out"
            : "Changed in/out range";
        case "setSource":
          return `Set the take and role of ${mediaName(command.src)}`;
        case "setScene":
          return `Set the scene to ${command.scene ? sceneName(command.scene, frame) : "None"}`;
      }
    });
  return pending
    ? [...new Set(labels)].filter(Boolean).join("; ") || fallback
    : joinEditLabels(labels, fallback);
}

/** Says which clips moved while the page's animation of them kept its old time. */
export const animationStayed = (clips: readonly { label: string }[]) =>
  clips.length === 1
    ? `${clips[0]!.label}'s animation stayed behind.`
    : `${clips.length} clips left their animation behind.`;
