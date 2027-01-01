import { ProjectFormatSchema } from "../projectFormat.ts";
import {
  MAX_PLAYBACK_RATE,
  MIN_PLAYBACK_RATE,
} from "@hyperframes/parsers/media-duration";
import { MAX_AUDIO_GAIN } from "@hyperframes/core/audio-gain";
import { MAX_AUTOMATION_POINTS } from "@hyperframes/core/audio-automation";
// The export worker loads this file in Node, which needs the extension.
import {
  canonicalMainVolume,
  CarveSettingsSchema,
  FxChainInputSchema,
  FxNodeSchema,
  MAX_FX_NODES,
} from "./fx.ts";
import { GradeEditSchema, GradeExtrasSchema, GradeSchema } from "./grade.ts";
import { BackgroundEditSchema, BackgroundSchema } from "./background.ts";
import {
  CornersSchema,
  ElementStyleEditSchema,
  ElementStyleSchema,
  fontFamily,
} from "./elementStyle.ts";
import { RegionEditSchema, RegionSchema } from "./region.ts";
import { SCENES } from "./scene.ts";
import { z } from "zod";

const frame = z.number().int().nonnegative();
const frames = z.number().int().positive();
const clipId = z.string().min(1).max(300);
const label = z.string().max(500);
/** The most ranges one `removeRanges` takes. */
export const MAX_REMOVE_RANGES = 10_000;
/** Static gain as written to `data-volume`: 0 is silence, MAX_AUDIO_GAIN is +12 dB. */
const volume = z
  .number()
  .min(0)
  .max(MAX_AUDIO_GAIN, "Gain goes up to +12 dB per stage.");
/** A clip-local volume point, as `setClip.automation` writes it and `timeline_read` shows it. */
export const VolumePointSchema = z.object({
  frame: z
    .number()
    .nonnegative()
    .describe("Clip-local frame, 0 is the clip's first; fractions are allowed"),
  gain: volume.describe(
    "Linear gain on top of the clip's own: 1 = no change, 0.5 = -6 dB, 0 = silence, up to +12 dB",
  ),
  shapeFrom: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe(
      "Keep the outgoing curve from this zero-based point in the current volume envelope",
    ),
});

/** Static CSS values are canonical to six decimals, beyond CSS parser float precision. */
const opacity = z
  .number()
  .min(0)
  .max(1)
  .overwrite((value) => Math.round(value * 1e6) / 1e6);

/** Native position edits are additive offsets, canonical to six decimal pixels. */
const position = z
  .number()
  .nullable()
  .overwrite((value) => {
    if (value === null) return null;
    const offset = Number(value.toFixed(6));
    return offset === 0 ? null : offset;
  })
  .describe(
    "Additive offset in composition CSS pixels, not a coordinate: positive x is right, positive y is down; null or zero clears it",
  );

/** Canonical at the given decimals, which survive the CSS parser's 32-bit floats exactly. */
const canonical = (decimals: number) => (value: number) =>
  Number(value.toFixed(decimals)) + 0;
/** A static inline `scale` axis: 1 is the clip's own size. */
const scale = z.number().min(0.01).max(100).overwrite(canonical(4));
/** A static inline `rotate` in degrees, clockwise. */
const rotation = z.number().min(-3600).max(3600).overwrite(canonical(2));
/** Pixels trimmed from one edge of the clip's own box, before scale and rotation. */
const cropEdge = z.number().min(0).max(20000).overwrite(canonical(2));
export const CropSchema = z.object({
  top: cropEdge,
  right: cropEdge,
  bottom: cropEdge,
  left: cropEdge,
});

export const SceneStepsSchema = z
  .array(
    z.strictObject({
      frame: z.int(),
      value: z.union([
        z.enum(SCENES),
        z.strictObject({
          enabled: z.boolean(),
          x: position,
          y: position,
          scaleX: scale.nullable(),
          scaleY: scale.nullable(),
          crop: CropSchema.strict().nullable(),
        }),
      ]),
    }),
  )
  .nonempty()
  .refine((steps) =>
    steps.every(({ frame }, i) =>
      i ? frame > steps[i - 1]!.frame : frame <= 0,
    ),
  );

export const KEYFRAME_PROPERTIES = [
  "position",
  "scale",
  "rotation",
  "crop",
  "opacity",
] as const;
/** Cutroom's speed presets, as the Inspector's Presets menu lists them. */
export const SPEED_PRESET_IDS = [
  "speed-into-cut",
  "speed-out-of-cut",
  "slow-mo-hit",
  "speed-through",
  "ease-in-out",
] as const;
export type SpeedPresetId = (typeof SPEED_PRESET_IDS)[number];
export const KEYFRAME_EASES = [
  "linear",
  "ease-in",
  "ease-out",
  "ease-in-out",
  "hold",
] as const;
const curveTime = z.number().min(0).max(1).overwrite(canonical(3));
/** Past 0 or 1 the value overshoots and comes back. */
const curveValue = z.number().min(-1).max(2).overwrite(canonical(3));
/** A keyframe's ease: a named one, or the control points of a CSS `cubic-bezier`. */
const KeyframeEaseSchema = z.union([
  z.enum(KEYFRAME_EASES),
  z.tuple([curveTime, curveValue, curveTime, curveValue]),
]);
/** A clip-local frame: 0 is the clip's first frame. Trims can leave keyframes outside the clip. */
const keyframeFrame = z.number().int().min(-1_000_000).max(1_000_000);
/** Keyframed position offsets are bounded so every generated CSS length stays exact. */
const offset = z
  .number()
  .min(-100_000)
  .max(100_000)
  .overwrite((value) => Number(value.toFixed(6)) + 0);
/** The value a keyframe holds for each property, in the static fields' units and precision. */
export const KeyframeValueSchemas = {
  position: z.object({ x: offset, y: offset }),
  scale: z.object({ x: scale, y: scale }),
  rotation,
  crop: CropSchema,
  opacity,
} as const;
/** Keyframes one property of a clip holds. */
export const MAX_KEYFRAMES = 1_000;
const track = <T extends z.ZodType>(value: T) =>
  z
    .array(
      z.object({
        frame: keyframeFrame,
        value,
        ease: KeyframeEaseSchema,
      }),
    )
    .min(1)
    .max(MAX_KEYFRAMES)
    .refine(
      (keyframes) =>
        keyframes.every(
          (keyframe, index) =>
            index === 0 || keyframe.frame > keyframes[index - 1]!.frame,
        ),
      "Keyframes are in frame order, one per frame.",
    );
/**
 * Animated properties, each a list of keyframes in frame order. A property listed here has no
 * static value: its static field is null while it has keyframes.
 */
export const KeyframesSchema = z
  .object({
    position: track(KeyframeValueSchemas.position),
    scale: track(KeyframeValueSchemas.scale),
    rotation: track(KeyframeValueSchemas.rotation),
    crop: track(KeyframeValueSchemas.crop),
    opacity: track(KeyframeValueSchemas.opacity),
  })
  .partial();

/**
 * Plain clip text: explicit breaks and preserved source line breaks use `\n`,
 * whitespace runs collapse to one space, and each line is trimmed. No-break spaces are content.
 */
export const canonicalText = (text: string) =>
  text
    .split(/\r\n?|\n/)
    .map((line) => line.replace(/[\t\f ]+/g, " ").replace(/^ | $/g, ""))
    .join("\n")
    .replace(/^\n+|\n+$/g, "");

/** Timeline labels show the first nonempty authored line, including text inside markup. */
export const firstTextLine = (text: string) =>
  text
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .find(Boolean)
    ?.slice(0, 500) ?? "";

export const FpsSchema = z.object({
  num: z.number().int().positive(),
  den: z.number().int().positive(),
});

export const ClipKindSchema = z.enum([
  "video",
  "audio",
  "voiceover",
  "image",
  "composition",
  "element",
]);

export const TITLE_POSITIONS = [
  "lower-left",
  "lower-center",
  "lower-right",
  "center",
  "top",
] as const;
export const TITLE_MOTIONS = [
  "none",
  "fade",
  "slide",
  "scale",
  "wipe",
] as const;
export const TITLE_WEIGHTS = [400, 500, 600, 700] as const;
export const TRANSITION_KINDS = ["dissolve", "dip"] as const;
export const TRANSITION_ALIGNMENTS = ["center", "start", "end"] as const;
export const TITLE_ALIGNMENTS = ["left", "center", "right"] as const;

/**
 * Every title value is written into an HTML attribute that CSS reads with `attr()`, so each is a
 * closed set, a number, or a strict pattern: none can carry markup or CSS.
 */
const titleColor = (digits: 6 | 8) =>
  z
    .string()
    .regex(
      new RegExp(`^#[0-9a-fA-F]{${digits}}$`),
      digits === 6
        ? "Use a colour as #rrggbb."
        : "Use a colour with alpha as #rrggbbaa.",
    )
    .overwrite((value) => value.toLowerCase());
const titleMotion = z.object({
  preset: z.enum(TITLE_MOTIONS),
  frames: frame.max(100_000).describe("Length in frames; ignored for none"),
});

export const TitleSchema = z.object({
  position: z.enum(TITLE_POSITIONS),
  font: fontFamily
    .nullable()
    .describe(
      "A font family the project declares with @font-face; null uses Instrument Sans if the timeline declares it, otherwise Inter",
    ),
  size: z
    .number()
    .int()
    .min(8)
    .max(2000)
    .describe("Font size in composition pixels"),
  weight: z.union(TITLE_WEIGHTS.map((weight) => z.literal(weight))),
  italic: z.boolean(),
  color: titleColor(6),
  align: z.enum(TITLE_ALIGNMENTS),
  plate: titleColor(8)
    .nullable()
    .describe("Background plate colour with alpha; null for no plate"),
  radius: CornersSchema.nullable().describe(
    "The plate's corner radius in pixels, or four: [top left, top right, bottom right, bottom left]; null for a tenth of the font size",
  ),
  shadow: z
    .object({
      color: titleColor(8),
      blur: z
        .number()
        .int()
        .min(0)
        .max(200)
        .describe("Blur radius in composition pixels"),
    })
    .nullable()
    .describe(
      "Drop shadow under the words, colour with alpha; null for none. Set as a whole object.",
    ),
  stroke: z
    .object({
      color: titleColor(6),
      width: z
        .number()
        .int()
        .min(1)
        .max(100)
        .describe("Thickness outside the letters in composition pixels"),
    })
    .nullable()
    .describe(
      "Outline around the letters; null for none. Set as a whole object.",
    ),
  in: titleMotion.describe("Entrance, anchored to the clip's first frame"),
  out: titleMotion.describe("Exit, ending on the clip's last frame"),
});

/**
 * A transition across a cut, stored on both clips' edges. The outgoing clip's media runs on past
 * the cut and the incoming clip's starts before it, so both play while the transition runs.
 */
export const TransitionSchema = z.object({
  kind: z
    .enum(TRANSITION_KINDS)
    .describe(
      "dissolve mixes the pictures; dip fades to black and back. Sound always crossfades",
    ),
  duration: frames.max(100_000).describe("Length in frames"),
  alignment: z
    .enum(TRANSITION_ALIGNMENTS)
    .describe(
      "center straddles the cut; start begins on it; end finishes on it",
    ),
});

/** A title change: fields left out keep their values, and a motion can change one of its parts. */
export const TitleEditSchema = TitleSchema.omit({ in: true, out: true })
  .extend({ in: titleMotion.partial(), out: titleMotion.partial() })
  .partial();

/** Most alternatives one clip can hold. */
export const MAX_VERSIONS = 12;
/** A version's name: one line of plain text, shown in the versions list. */
export const VersionNameSchema = z
  .string()
  .overwrite((name) => name.replace(/\s+/g, " ").trim())
  .pipe(
    z
      .string()
      .min(1, "Name each version.")
      .max(60, "Version names are at most 60 characters.")
      .refine(
        (name) => !/\p{Cc}/u.test(name),
        "Version names cannot contain control characters.",
      ),
  );
export const VersionSchema = z.object({
  name: VersionNameSchema,
  src: z
    .string()
    .min(1)
    .max(2_000)
    .describe(
      "The version's file as this composition writes it, from its folder: compositions/fan.html in index.html",
    ),
  sourceIn: z
    .number()
    .nonnegative()
    .optional()
    .describe(
      "In point in source seconds. Defaults to the current In for the same file, the first picture for a different video or zero for new audio",
    ),
});
/**
 * Source storage counts the In in source frames and adds the rate that converts them to exact
 * source time. Commands give the In in seconds.
 */
export const StoredVersionSchema = VersionSchema.extend({
  sourceIn: z.number().optional(),
  sourceFps: z.number().positive().optional(),
});
export const TimelineVersionSchema = StoredVersionSchema.extend({
  sourceDuration: z.number().positive().optional(),
  silent: z.literal(true).optional(),
  offline: z.literal(true).optional(),
  fits: z.boolean().optional(),
  shortBy: z.number().int().positive().optional(),
});
/** Two or more alternatives with distinct names. */
export const VersionsSchema = z
  .array(VersionSchema)
  .min(2, "A clip holds at least two versions.")
  .max(MAX_VERSIONS, `A clip holds at most ${MAX_VERSIONS} versions.`)
  .refine(
    (versions) =>
      new Set(versions.map(({ name }) => name)).size === versions.length,
    "Each version needs its own name.",
  );
const versionIndex = z
  .number()
  .int()
  .nonnegative()
  .max(MAX_VERSIONS - 1)
  .describe("The version's place in the clip's versions list, 0 is the first");

export const ClipSchema = z.object({
  id: clipId,
  track: frame,
  kind: ClipKindSchema,
  start: frame,
  duration: frames,
  /** Seconds into the source for video, audio, and sub-compositions; null for other clips. */
  mediaStart: z.number().nonnegative().nullable(),
  playbackRate: z.number().positive(),
  /** Unrounded source width in timeline frame units, retained across speed edits. */
  speedSpan: z
    .object({ frames, rate: z.number().positive(), phase: z.number() })
    .optional(),
  src: z.string().nullable(),
  captions: z.literal(true).optional(),
  /** Length of the source media in seconds when it could be probed; video and audio only. */
  sourceDuration: z.number().positive().nullable(),
  /** The source restarts at the clip's In point when it reaches its end. */
  loop: z.literal(true).optional(),
  /** Whether the clip plays sound: audio, and video that is neither muted nor declared silent. */
  hasAudio: z.boolean(),
  authoredAudioGroupId: z
    .string()
    .optional()
    .describe(
      "Authored audio bus referenced by the clip, even without a matching declaration in timeline.authoredAudioGroups",
    ),
  trackGainWarning: z
    .string()
    .optional()
    .describe(
      "When present, track gain does not apply to this clip. Its authored audio group is preserved.",
    ),
  link: z.string().nullable(),
  label: z.string().nullable(),
  /** First authored line of text, projected from the parsed composition for timeline labels. */
  textPreview: z.string().max(500).optional(),
  /** Projected by the parser, never written back. */
  sceneValues: z
    .string()
    .optional()
    .describe(
      "The values this clip gives its scene's variables, as JSON. Variables it leaves out keep the scene's defaults",
    ),
  volume: z
    .number()
    .nonnegative()
    .nullable()
    .describe("Linear clip gain, 1 = 0 dB, null = unity"),
  /** Projected by the parser, never written back. */
  holdsFootage: z
    .literal(true)
    .optional()
    .describe(
      "Set on an element that holds a video, or sound and no text. A ripple cuts it as it cuts footage, and shortens other elements in place",
    ),
  /** Projected by the parser from the scene's file, never written back. */
  sceneLength: z
    .number()
    .positive()
    .optional()
    .describe(
      "How long the composition this clip plays is, in seconds. The clip can be longer, which holds or hides what the composition ends on; a transition out of it needs composition left to play",
    ),
  /** Static inline opacity; null leaves the authored stylesheet in control. */
  opacity: opacity.nullable(),
  x: position.default(null),
  y: position.default(null),
  scaleX: scale
    .nullable()
    .default(null)
    .describe(
      "Static scale, 1 = the clip's own size; null with scaleY when unset",
    ),
  scaleY: scale.nullable().default(null),
  rotation: rotation
    .nullable()
    .default(null)
    .describe("Static clockwise rotation in degrees about the clip's centre"),
  crop: CropSchema.nullable()
    .default(null)
    .describe(
      "Pixels cut from each edge of the clip's own box. It does not change layout",
    ),
  keyframes: KeyframesSchema.nullable()
    .default(null)
    .describe(
      "Animated position, scale, rotation, crop and opacity: per property, keyframes {frame, value, ease} in clip-local frames (0 is the clip's first frame), in the same units as the static fields, which are null while their property has keyframes. Before the first keyframe the property holds its value, and after the last. ease shapes the motion from that keyframe to the next: linear, ease-in, ease-out, ease-in-out, or hold, which keeps the value until the next keyframe. Keyframes travel with the clip through moves and trims; a trimmed clip can keep keyframes outside it. null is none.",
    ),
  text: z
    .string()
    .nullable()
    .default(null)
    .describe(
      "The words of a text element, with line breaks at <br> and preserved source newlines; null for media and elements without text. setClip.text replaces them unless sourceRestrictions.text says why it cannot.",
    ),
  variableBindings: z
    .object({
      text: z.string().optional(),
      color: z.string().optional(),
      font: z.string().optional(),
      image: z.string().optional(),
    })
    .optional()
    .describe(
      "Authored text, inline colour, inline font, and image source variable ids",
    ),
  title: TitleSchema.nullable()
    .default(null)
    .describe(
      "A Cutroom title's look and motion; null for every other clip. Change it with setClip.title and its words with setClip.text.",
    ),
  region: RegionSchema.nullable()
    .default(null)
    .describe(
      "A zoom on this clip, or an adjustment layer's zoom, blur or highlight; null for none. Change it with setClip.region.",
    ),
  adjustment: z
    .boolean()
    .default(false)
    .describe(
      "An adjustment layer: a clip that draws nothing itself and applies its region and grade to the picture on the video tracks below it while it plays",
    ),
  style: ElementStyleSchema.default({}).describe(
    "The clip's inline look, as setClip.style writes it: text style on text elements, fill, corner radius, shadow, blur, layout size, blend mode, mask, and fit on video and images. A field is left out when the clip sets no inline value Cutroom can read; the composition's stylesheets and animation then decide it.",
  ),
  grade: GradeSchema.nullable()
    .default(null)
    .describe(
      "The editable colour grade on a video, image or adjustment layer. Change it with setClip.grade; sourceRestrictions.grade says why it cannot be changed.",
    ),
  gradeExtras: GradeExtrasSchema.optional().describe(
    "Additional settings kept in the clip's source through grade edits and resets. An effect or a source-only LUT uses frame capture. A source-only LUT cannot be replaced with setClip.",
  ),
  gradeFrom: z
    .literal("source")
    .optional()
    .describe(
      "Set when grade is the source grade of the clip's file, from setSourceGrade, rather than the clip's own. setClip.grade then starts the clip's own grade from it",
    ),
  background: BackgroundSchema.nullable()
    .default(null)
    .describe(
      "A video's background is removed: only the subject shows, over the tracks below, with its edge pulled in by shrink and feathered by soften, in source pixels. null keeps the background. Change it with setClip.background; the matte is made after the edit, and stock HyperFrames shows the original picture.",
    ),
  portraitLayout: z
    .literal(true)
    .optional()
    .describe(
      "Uses the upright layouts in a portrait project. Earlier scenes retain their original framing until the scene is set again.",
    ),
  cameraCloseUp: z
    .literal(true)
    .optional()
    .describe(
      "An older Camera shot with an automatic close-up. Reset the source head box to return to full frame.",
    ),
  sceneSteps: SceneStepsSchema.optional().describe(
    "Present instead of scene when a synced camera or screen clip's layout changes inside it: ordered changes at clip-local frames, each a scene name or a frozen placement left by releasing that interval, held until the next. Frames before 0 are kept for trimming back. Change it with setScene",
  ),
  scene: z
    .enum(SCENES)
    .optional()
    .describe(
      "The layout a synced camera or screen piece shows: camera or screen full frame, side (screen on the left two thirds, camera in the right third), inset (camera in a 480 by 360 box at the bottom right over the screen) or half (camera in the right half). In a portrait frame, side stacks them, the whole screen above the camera in the bottom half, half is that camera alone, and the inset sits at the right above where apps draw their buttons. Its position, scale, crop and enabled follow from it. Omitted when the clip is placed by hand. Change it with setScene",
    ),
  /** Authored clip-edge fades in frames; playback proportionally scales them to fit. */
  fadeIn: frame
    .default(0)
    .describe(
      "Authored fade-in frames. Effective fades are proportionally clamped to duration",
    ),
  fadeOut: frame
    .default(0)
    .describe(
      "Authored fade-out frames. Effective fades are proportionally clamped to duration",
    ),
  pictureFadeIn: frames
    .optional()
    .describe(
      "Frames the picture takes to fade in from what lies beneath it, or from black on the bottom track; left out when it doesn't",
    ),
  pictureFadeOut: frames
    .optional()
    .describe(
      "Frames the picture takes to fade out to what lies beneath it, or to black on the bottom track; left out when it doesn't",
    ),
  transitionIn: TransitionSchema.nullable()
    .default(null)
    .describe(
      "The transition from the clip ending where this one starts on its track; null for a cut",
    ),
  transitionOut: TransitionSchema.nullable()
    .default(null)
    .describe(
      "The transition to the clip starting where this one ends; the same value as that clip's transitionIn",
    ),
  /** HyperFrames clip-local automation, stored in its native attribute format. */
  automation: z
    .string()
    .nullable()
    .default(null)
    .describe(
      "HyperFrames clip-local automation JSON, which may contain baked volume ramps",
    ),
  fx: z
    .array(FxNodeSchema)
    .max(MAX_FX_NODES)
    .default([])
    .describe(
      "Audio effects on the clip's sound, in signal order, from HyperFrames' data-fx-chain. enabled false is bypassed. Change them with setClip.fx",
    ),
  carve: CarveSettingsSchema.nullable()
    .default(null)
    .describe(
      "The voices this bed is carved under, from HyperFrames' data-fx-carve; its bands are the fx entries marked carve. null for none. Carve with audio_carve",
    ),
  versions: z
    .array(TimelineVersionSchema)
    .min(2)
    .max(MAX_VERSIONS)
    .optional()
    .describe(
      "Alternatives this clip can show, in order. Only the active one plays in preview and export.",
    ),
  versionIndex: versionIndex.optional(),
  versionSilent: z.literal(true).optional(),
  /** False while `data-hidden` keeps the clip out of preview and render. */
  enabled: z.boolean(),
  /** An audio element muted in the source, or a video's own sound muted in the editor. */
  audioMuted: z.literal(true).optional(),
  /** Set while `data-start` names another clip and still resolves to `start`. */
  startRef: z.object({ clipId, offset: z.number().int() }).nullable(),
  /** Source restrictions are projected by the parser, never persisted in clip attributes. */
  sourceRestrictions: z
    .object({
      copy: z.string().optional(),
      /** The page's code names the clip or something in it, so each new piece needs names of its own. */
      ownIds: z.literal(true).optional(),
      split: z.string().optional(),
      words: z.string().optional(),
      remove: z.string().optional(),
      text: z.string().optional(),
      title: z.string().optional(),
      fx: z.string().optional(),
      grade: z.string().optional(),
      transform: z.string().optional(),
      imageVariable: z.string().optional(),
    })
    .optional(),
});

export const audioTrackRoles = [
  "dialogue",
  "voiceover",
  "music",
  "effects",
] as const;

export const AudioTrackRoleSchema = z.enum(audioTrackRoles);

export const TrackSchema = z.object({
  index: frame,
  kind: z.enum(["video", "audio"]),
  name: z.string().nullable(),
  role: AudioTrackRoleSchema.optional().describe(
    "Sound role for audio tracks: dialogue, voiceover, music, or effects. Omitted infers from clip kind.",
  ),
  locked: z.boolean(),
  autoSelect: z.boolean(),
  syncLock: z.boolean(),
  enabled: z.boolean().default(true),
  muted: z.boolean().default(false),
  solo: z.boolean().default(false),
  volume: volume
    .default(1)
    .describe(
      "Linear track gain on top of each clip's gain: 0 is silence, 1 = 0 dB. Independent group stage, up to +12 dB per stage; authored-group clips are excluded and carry trackGainWarning",
    ),
  fx: z
    .array(FxNodeSchema)
    .max(MAX_FX_NODES)
    .default([])
    .describe(
      "Audio effects on the track's bus, after its clips' own effects and before its gain. Excludes clips with trackGainWarning",
    ),
});

export const MarkerColorSchema = z.enum([
  "blue",
  "cyan",
  "green",
  "yellow",
  "red",
  "pink",
  "purple",
]);

export const MarkerSchema = z.object({
  id: z.string().min(1).max(200),
  frame,
  duration: frame,
  name: label,
  note: z.string().max(20_000),
  color: MarkerColorSchema,
});

/** Half-open frame range `[in, out)`; either side may be unset. */
export const RangeSchema = z.object({
  in: frame.nullable(),
  out: frame.nullable(),
});

/** A bus: clips join it with `data-audio-group`, skipping their track's gain and effects. */
export const AudioGroupSchema = z.object({
  id: z.string(),
  volume: z.number(),
  label: z.string().optional(),
  muted: z
    .boolean()
    .default(false)
    .describe("Muted buses drop every member in preview and export"),
  solo: z
    .boolean()
    .default(false)
    .describe(
      "While anything is soloed, a clip sounds when its track or its bus is soloed. Saved and exported like track solo; mute wins",
    ),
  fx: z
    .array(FxNodeSchema)
    .max(MAX_FX_NODES)
    .default([])
    .describe("Effects on the bus, after its members' own and before its gain"),
  automated: z
    .boolean()
    .default(false)
    .describe(
      "The bus has an automation lane, which owns its gain while it plays. setAudioGroup automation: null clears it",
    ),
  sourceRestriction: z.string().optional(),
});

/** Main gain is a gain effect on the root's chain (`mainChain`), which holds -60 to +12 dB. */
export const MIN_MAIN_VOLUME = 0.001;
const mainVolume = z
  .number()
  .min(MIN_MAIN_VOLUME, "Main gain goes down to -60 dB.")
  .max(MAX_AUDIO_GAIN, "Gain goes up to +12 dB per stage.")
  .overwrite(canonicalMainVolume);

export const MainSchema = z.object({
  volume: mainVolume
    .default(1)
    .describe(
      "Linear gain over the whole mix, after its effects: -60 to +12 dB",
    ),
  fx: z
    .array(FxNodeSchema)
    .max(MAX_FX_NODES)
    .default([])
    .describe("Effects on the whole mix, in order, before its gain"),
  sourceRestriction: z.string().optional(),
});

const unit = z.number().min(0).max(1);
const HeadBoxSchema = z
  .object({ x: unit, y: unit, width: unit.positive(), height: unit.positive() })
  .refine(
    ({ x, y, width, height }) => x + width <= 1 && y + height <= 1,
    "The head box must lie inside the picture.",
  );

const SourceRangesSchema = z.array(z.tuple([z.number(), z.number()]));
const takenByRipple = z
  .record(z.string(), SourceRangesSchema)
  .describe(
    "What speed changes and ripple trims on other tracks took out of each file with a script, in seconds of the file, by src. Undoing one of them puts it back",
  );
export type SourceRanges = z.infer<typeof takenByRipple>;

export const SourceSchema = z.object({
  take: z
    .object({
      id: z.string().min(1),
      offset: z
        .number()
        .nonnegative()
        .describe("Seconds from the take's start to the file's start"),
    })
    .optional()
    .describe(
      "The take the file was recorded in: files of one take play on one clock",
    ),
  role: z
    .enum(["camera", "screen"])
    .optional()
    .describe("What the file shows: the camera or the screen"),
  head: HeadBoxSchema.optional().describe(
    "The subject's box as fractions of the source picture. Without a box, Camera fills the frame without extra zoom. Side by side, Inset and Camera half assume 0.33, 0.10, 0.34, 0.65.",
  ),
  /** The picture's size in pixels, measured when its role is set; scenes need it to place the file. */
  size: z
    .object({ width: z.number().positive(), height: z.number().positive() })
    .optional(),
});

export const MOTION_BLUR_PRESETS = ["subtle", "strong"] as const;

export const TimelineSchema = z.object({
  fps: FpsSchema,
  duration: frame,
  tracks: z.array(TrackSchema),
  clips: z.array(ClipSchema),
  markers: z.array(MarkerSchema),
  range: RangeSchema,
  authoredAudioGroups: z
    .array(AudioGroupSchema)
    .optional()
    .describe(
      "Authored audio buses (HyperFrames <hf-audio-group>) in this composition, including empty ones. Each volume is linear gain. sourceRestriction explains why setAudioGroup cannot edit it",
    ),
  main: MainSchema.optional().describe(
    "The master bus over the whole mix, after every track and bus: its gain and effect chain. Omitted at unity with no effects. Change it with setMaster",
  ),
  look: GradeSchema.optional().describe(
    "The timeline's look: one colour grade over every frame of the whole timeline, titles included, applied after every track and clip grade, the picture's counterpart of main. Edits never split or shorten it. Omitted when the timeline has none. Change it with setLook",
  ),
  motionBlur: z
    .enum([...MOTION_BLUR_PRESETS, "custom"])
    .optional()
    .describe(
      "Motion blur on fast-moving elements over the whole timeline. custom has settings neither preset has, written in the source. Omitted when off. Change it with setMotionBlur",
    ),
  sourceGrades: z
    .record(z.string(), GradeSchema)
    .optional()
    .describe(
      "Source grades by media path: one colour grade for every video or image clip of that file, as a HyperFrames <hf-color-group>. A clip's own grade overrides it. Change it with setSourceGrade",
    ),
  sources: z
    .record(z.string(), SourceSchema)
    .optional()
    .describe(
      "Source files with a take or role, by src. Omitted when none has one. Change one with setSource",
    ),
  /** Projected by the parser from the project's `@font-face` rules, never written back. */
  fonts: z
    .array(z.string())
    .optional()
    .describe(
      "Font families the project declares; a title's font is one of these or null. Omitted when it declares none.",
    ),
  /** Projected by the server from the project's scripts, never written back. */
  cutWords: z
    .record(z.string(), SourceRangesSchema)
    .optional()
    .describe(
      "Where the words cut from each file with a script lie in it, in seconds, by src. A clip that only follows a ripple never plays into them",
    ),
  takenByRipple: takenByRipple.optional(),
  /** Projected by the server from the scene files on disk, never written back. */
  footageScenes: z
    .array(z.string())
    .optional()
    .describe(
      "Scenes on this timeline that play video or audio, in their own file or a scene inside it, by src. A ripple cuts them as it cuts footage, and shortens other scenes in place. Omitted when there are none.",
    ),
});

export const InsertClipSchema = z.object({
  id: clipId
    .optional()
    .describe(
      "Element id, never used before in this project; when omitted, the file name and a random suffix",
    ),
  kind: z
    .enum(["video", "audio", "voiceover", "image"])
    .describe(
      "The kind media_files returns for the file; a video inserted as image, or an image as video, is refused",
    ),
  src: z
    .string()
    .min(1)
    .max(2_000)
    .describe(
      "Media path as the composition writes it, from the composition file's folder: media/talk.mp4 in index.html, ../media/talk.mp4 in compositions/scene.html",
    ),
  duration: frames
    .optional()
    .describe(
      "Length in timeline frames. Omit to use the remaining picture for video, the remaining file for audio or 5 seconds for an image",
    ),
  mediaStart: z
    .number()
    .nonnegative()
    .overwrite((seconds) => Math.round(seconds * 1e6) / 1e6)
    .optional()
    .describe(
      "Seconds into the source where the clip begins, to the microsecond. Defaults to the first picture for a video with no duration, otherwise zero",
    ),
  label: label.optional(),
  volume: volume.optional(),
  muted: z.boolean().default(false).describe("Video only: drop its sound"),
});

const titleText = z
  .string()
  .max(20_000)
  .overwrite(canonicalText)
  .refine((text) => text.length > 0, "Text cannot be empty.");

export const InsertTitleSchema = z.object({
  id: clipId
    .optional()
    .describe(
      "Element id, never used before in this project; when omitted, title and a random suffix",
    ),
  kind: z.literal("title"),
  text: titleText.describe("The title's words; a newline starts a new line"),
  duration: frames
    .optional()
    .describe("Length on the timeline in frames; 5 seconds when omitted"),
  title: TitleEditSchema.default({}).describe(
    "Look and motion. Omitted fields take the defaults: lower-left, the composition's font at weight 600 and a size that suits the frame (64 px on 1920x1080, 104 px on 1080x1920), white, left aligned, no plate, a 0.4 s fade in and a 0.3 s fade out. The entrance stays on the clip's first frame and the exit on the last through every edit; a razor keeps the entrance on the first piece and the exit on the second.",
  ),
  label: label.optional(),
});

export const InsertCompositionSchema = z.object({
  id: clipId
    .optional()
    .describe(
      "Host element id, never used before in this project; when omitted, the file name and a random suffix",
    ),
  kind: z.literal("composition"),
  src: z
    .string()
    .min(1)
    .max(2_000)
    .describe(
      "The sub-composition's HTML file as this composition writes it, from its folder: compositions/intro.html in index.html",
    ),
  duration: frames
    .optional()
    .describe(
      "Length on the timeline in frames; the composition's own length when omitted",
    ),
  label: label.optional(),
});

export const InsertAdjustmentSchema = z.object({
  id: clipId
    .optional()
    .describe(
      "Element id, never used before in this project; when omitted, adjustment and a random suffix",
    ),
  kind: z.literal("adjustment"),
  duration: frames
    .optional()
    .describe("Length on the timeline in frames; 3 seconds when omitted"),
  region: RegionEditSchema.extend({
    effect: RegionSchema.shape.effect,
  })
    .optional()
    .describe(
      "A region effect to add to the layer. Omit region to insert an empty adjustment layer for grading part of the timeline; grade the whole timeline with setLook. A zoom defaults to a 0.5 s ease-in-out ramp at each end; blur and highlight show at full strength from the first frame to the last.",
    ),
  label: label.optional(),
});

const clipIds = z.array(clipId).min(1).max(10_000);
const slipOptions = {
  by: z
    .number()
    .int()
    .describe(
      "Frames to shift the source window. Positive shows later material.",
    ),
  linked: z
    .boolean()
    .default(true)
    .describe(
      "Set false to slip only the named clips, leaving linked partners in place.",
    ),
};
const soloRule =
  "While anything is soloed, a clip sounds when its track or its bus is soloed; mute wins";
/** A speed multiplier, 10% to 1000%, to six decimals. */
const playbackRate = z
  .number()
  .min(MIN_PLAYBACK_RATE)
  .max(MAX_PLAYBACK_RATE)
  .overwrite((value) => Math.round(value * 1e6) / 1e6);
/** Ids for the pieces a command cuts off, so a caller knows a new clip's id before it exists. */
const pieceIds = z
  .record(clipId, z.array(clipId).min(1).max(10_000))
  .optional()
  .describe(
    "New ids for the pieces this command cuts off, keyed by source clip id in cut order (a ripple through several ranges cuts last range first); unnamed pieces get random ids, and an id ever used in the project is refused with duplicate_id",
  );

export const CLIPBOARD_HISTORY = 32;
export const CLIPBOARD_PROJECTS = 32;

export const ClipboardSchema = z.object({
  id: z.string().min(1),
  clips: z.array(ClipSchema).min(1).max(10_000),
});

export const CopyClipsSchema = z.object({
  composition: z.string().min(1).default("index.html"),
  clipIds,
  expectedRevision: z.string().min(1),
});

export const SetFormatSchema = ProjectFormatSchema.safeExtend({
  type: z.literal("setFormat"),
  matchSourceVersion: z.string().min(1).optional(),
}).describe(
  "Change the picture size and frame rate, on its own in the batch. Each clip edge snaps to the new grid and source timing is preserved; timeline_format_preview shows the effect first. The reply is always the complete timeline at the new rate, with every clip field",
);

const clipAttributes = {
  volume: volume
    .nullable()
    .optional()
    .describe(
      "Linear clip gain, 0 for silence, 1 = 0 dB, null = unity, up to +12 dB",
    ),
  fadeIn: frame
    .optional()
    .describe(
      "Sound fade-in length in frames; 0 clears it. Clips without sound refuse it; pictureFadeIn fades the picture. Playback scales both fades by min(1, duration / (fadeIn + fadeOut)) to fit the clip.",
    ),
  fadeOut: frame
    .optional()
    .describe(
      "Sound fade-out length in frames; 0 clears it. Clips without sound refuse it; pictureFadeOut fades the picture. Playback scales both fades by min(1, duration / (fadeIn + fadeOut)) to fit the clip.",
    ),
  pictureFadeIn: frame
    .optional()
    .describe(
      "Picture fade-in length in frames, from black or from the tracks beneath; 0 clears it. For video, image and composition clips. Linked sound keeps its own fadeIn",
    ),
  pictureFadeOut: frame
    .optional()
    .describe(
      "Picture fade-out length in frames, to black or to the tracks beneath; 0 clears it. It stays on the clip's end through trims",
    ),
  fx: FxChainInputSchema.optional().describe(
    "Replace the clip's audio effects, in signal order. Each entry is an effect {type, params, enabled, id}, a preset {preset} or a job {job}; an entry naming an existing id keeps the values it leaves out. [] removes them",
  ),
  opacity: opacity.nullable().optional(),
  x: position.optional(),
  y: position.optional(),
  scale: scale
    .nullable()
    .optional()
    .describe("Both scale axes; 1 or null resets"),
  scaleX: scale
    .nullable()
    .optional()
    .describe("Width scale; 1 is the clip's own size"),
  scaleY: scale
    .nullable()
    .optional()
    .describe("Height scale; 1 is the clip's own size"),
  rotation: rotation
    .nullable()
    .optional()
    .describe("Degrees clockwise about the centre; 0 or null resets"),
  crop: CropSchema.partial()
    .nullable()
    .optional()
    .describe(
      "Pixels off each edge of the clip's own box; omitted edges keep their values, null clears",
    ),
  keyframes: KeyframesSchema.nullable()
    .optional()
    .describe(
      "Replace the clip's complete set of animation tracks. Null clears the tracks.",
    ),
  grade: GradeEditSchema.nullable()
    .optional()
    .describe(
      "Change a video, image or adjustment layer's colour grade: fields left out keep their values. null resets the grade, keeping additional source settings and their LUT on clips with gradeExtras. Use lut: null to remove an editable LUT. Otherwise null returns a clip to its file's source grade if present. Check the picture with timeline_view.",
    ),
  region: RegionEditSchema.nullable()
    .optional()
    .describe(
      "Set, change or remove the clip's zoom, or an adjustment layer's effect. Omitted fields keep their values, or take the effect's defaults when the clip has none; null removes it. Blur and highlight need an adjustment layer.",
    ),
};

const keyframePoint = z.strictObject({
  frame: keyframeFrame.describe(
    "Clip-local frame, 0 is the clip's first frame; inside the clip",
  ),
  value: z
    .union([
      z.number(),
      z.strictObject({ x: z.number(), y: z.number() }).partial(),
      CropSchema.partial().strict(),
    ])
    .optional()
    .describe(
      "position and scale take {x, y}; crop takes {top, right, bottom, left}; rotation and opacity take a number. Omitted fields, or an omitted value, keep what the clip shows at that frame",
    ),
  ease: KeyframeEaseSchema.optional().describe(
    "The motion from this keyframe to the next: a named ease, or a custom curve as the four numbers of a CSS cubic-bezier, [x1, y1, x2, y2], where a y below 0 or above 1 overshoots; omitted keeps the keyframe's ease, linear for a new one",
  ),
});
const keyframeFrames = z
  .array(keyframeFrame)
  .min(2)
  .max(MAX_KEYFRAMES)
  .refine(
    (frames) => new Set(frames).size === frames.length,
    "Give each keyframe once.",
  );

export const CommandSchema = z.discriminatedUnion("type", [
  SetFormatSchema,
  z
    .object({
      type: z.literal("move"),
      clipIds,
      by: z
        .number()
        .int()
        .default(0)
        .describe("Frames to shift; negative moves earlier"),
      trackBy: z
        .number()
        .int()
        .default(0)
        .describe("Tracks to shift the named clips"),
      trackClipIds: clipIds
        .optional()
        .describe(
          "Which named clips shift tracks; omitted shifts every named clip. Other named clips and linked partners still move in time.",
        ),
      linked: z
        .boolean()
        .default(true)
        .describe(
          "False moves only the named clips and leaves their linked partners where they are",
        ),
      mode: z
        .enum(["overwrite", "place"])
        .default("overwrite")
        .describe(
          "overwrite replaces covered frames on every moving clip's destination track; place refuses overlaps",
        ),
      ids: pieceIds,
    })
    .describe("Move clips and their linked partners, overwriting by default."),
  z
    .object({
      type: z.literal("trim"),
      clipId,
      edge: z.enum(["start", "end"]),
      to: z
        .number()
        .int()
        .describe(
          "Timeline frame the edge moves to. A ripple trim keeps the clip's start, so a start edge may go below 0 to show earlier source from where the clip begins",
        ),
      ripple: z
        .boolean()
        .default(false)
        .describe(
          "Keep the clip's start; cut and ripple participating tracks by the exact length change. Refused when shortening would remove a whole clip on any track; lift or remove it first, or send ripple: false",
        ),
      linked: z.boolean().default(true),
      ids: pieceIds,
    })
    .describe(
      "Trim one edge of a clip. Every linked partner's same edge moves by the same number of frames.",
    ),
  z
    .object({
      type: z.literal("trimPlayhead"),
      clipIds,
      edge: z.enum(["start", "end"]),
      at: frame,
      ripple: z.boolean().default(false),
      linked: z.boolean().default(true),
      ids: pieceIds,
    })
    .describe(
      "Trim one edge of each named clip at the playhead. Equal ripple trims close time on participating tracks, and refuse to remove a whole clip on any track; lift or remove it first, or send ripple: false.",
    ),
  z
    .object({
      type: z.literal("roll"),
      from: clipId,
      to: clipId,
      by: z.number().int(),
      linked: z
        .boolean()
        .default(true)
        .describe(
          "False rolls only this cut, leaving linked partners' cuts where they are. For a J or L cut, send one per sound cut of the group with the same by",
        ),
    })
    .describe(
      "Move the cut between two adjacent clips by this many frames, without rippling the timeline.",
    ),
  z
    .object({
      type: z.literal("swap"),
      from: clipId,
      to: clipId,
      linked: z.boolean().default(true),
    })
    .describe(
      "Swap two adjacent clips, with linked partners by default. Remove transitions touching the clips first.",
    ),
  z
    .object({
      type: z.literal("split"),
      at: frame,
      autoSelect: z
        .boolean()
        .optional()
        .describe(
          "The named targets came from auto-select. Leave unsupported clips and their linked partners whole. Omitted clipIds also uses this behavior.",
        ),
      clipIds: clipIds
        .optional()
        .describe(
          "Clips to cut; defaults to every clip under `at` on unlocked auto-select tracks",
        ),
      ids: pieceIds,
    })
    .describe("Razor clips and their linked partners at a frame."),
  z
    .object({
      type: z.literal("freeze"),
      clipId,
      at: frame.describe("A timeline frame within the video clip"),
      mode: z
        .enum(["insert", "replace"])
        .default("insert")
        .describe(
          "Replace holds the entire video at this frame and keeps its original length and position.",
        ),
      id: z
        .string()
        .regex(/^[a-zA-Z0-9_-]{1,80}$/)
        .optional(),
      ids: pieceIds,
    })
    .describe(
      "Freeze a local video frame. Insert adds a silent two-second still at an interior frame and ripples participating tracks; linked audio resumes with the right half. Replace holds the picture for the original clip length and leaves linked audio in place.",
    ),
  z
    .object({
      type: z.literal("remove"),
      clipIds,
      ripple: z
        .boolean()
        .default(false)
        .describe(
          "Remove the selected time ranges across participating tracks, cutting overlapping clips and closing the full gap. Refused when that would remove a whole clip not in clipIds; add it to clipIds, or lift with ripple: false. When the error's reason is long_selected, its clipIds names long clips in this remove, such as a bed sent with a shot: drop them instead",
        ),
      ids: pieceIds,
    })
    .describe("Lift or ripple delete clips and their linked partners."),
  z
    .object({
      type: z.literal("removeRange"),
      from: frame.describe("First timeline frame to remove"),
      to: frame.describe("Frame after the last one to remove"),
      ripple: z
        .boolean()
        .default(false)
        .describe(
          "Close the removed time instead of leaving a gap. This can remove whole clips on autoSelect tracks, but not on tracks that only follow through syncLock: turn autoSelect on to include them, or turn both switches off to exclude the track",
        ),
      ids: pieceIds,
    })
    .describe(
      "Lift or ripple delete a time range on unlocked auto-select tracks, cutting clips across its edges, as In and Out with nothing selected. Removing time through the middle of a text element or still image shortens it; video, audio and sub-compositions split. Ripple delete also cuts and closes the range on unlocked tracks with sync lock on.",
    ),
  z
    .object({
      type: z.literal("removeRanges"),
      ranges: z
        .array(
          z.object({
            from: frame.describe("First timeline frame to remove"),
            to: frame.describe("Frame after the last one to remove"),
          }),
        )
        .min(1)
        .max(MAX_REMOVE_RANGES)
        .describe(
          "Ranges in the timeline's frames before this command, in any order; overlapping or touching ranges count as one",
        ),
      ripple: z
        .boolean()
        .default(false)
        .describe("Close the removed time instead of leaving gaps"),
      shortenThrough: clipIds
        .optional()
        .describe(
          "When rippling, trim these clips from their tails instead of splitting them where they span a whole range. Speed ramps and changing envelopes still split. Linked clips must agree.",
        ),
      ids: pieceIds,
    })
    .describe(
      "removeRange for several ranges at once, each given as the timeline is now, so none needs adjusting for the others. Ripple delete cuts them last first.",
    ),
  z
    .object({
      type: z.literal("join"),
      from: clipId,
      to: clipId.describe("The clip that starts where `from` ends"),
      skipUnsupportedSource: z
        .boolean()
        .optional()
        .describe(
          "In a batch of joins, leave this cut alone if its source cannot be joined safely",
        ),
    })
    .describe(
      "Join two pieces of one clip back into one at a through edit, with their linked partners, as Resolve's Join Clips does. Refused unless razoring the joined clip there would give back exactly these pieces: same file, continuous source and nothing changed on either side, keyframes and volume points included, with no speed ramp on either piece and no fade or transition at the cut. Keyframes and volume points carry over.",
    ),
  z
    .object({
      type: z.literal("closeGap"),
      track: frame,
      at: frame.describe("Any frame inside the gap"),
    })
    .describe(
      "Close the empty gap between clips on a track. Everything after it moves earlier by its length on participating tracks. Refused when a clip on one of those tracks is in the gap, naming it. The space after a track's last clip is not a gap.",
    ),
  z
    .object({ type: z.literal("closeGaps") })
    .describe(
      "Close every gap on the timeline at once: each stretch where nothing plays on the lowest video track or on any unlocked track with sync lock on. Everything after a gap moves earlier together, markers and review notes too, and generated captions are laid out again. Nothing is cut. A gap that a title, B-roll or sound plays across stays open, as does one that would put linked clips out of sync; notices says how many and on which tracks. Refused when there is no gap to close.",
    ),
  z
    .object({ type: z.literal("slip"), clipId, ...slipOptions })
    .describe(
      "Slip a video, audio or composition clip: it shows an earlier or later part of its source in the same place and length. Linked partners slip with it. Keyframes and volume points move with the content they animate, as in a trim. Refused past either end of the source or past a transition's media, saying how far it can go.",
    ),
  z
    .object({ type: z.literal("slipClips"), clipIds, ...slipOptions })
    .describe(
      "Slip several clips by the same frame count. Each clip shifts once, even when you name both linked partners. If one clip lacks enough source, none move.",
    ),
  z
    .object({
      type: z.literal("slide"),
      clipIds: clipIds.describe(
        "The clips to slide; their linked partners come too. Clips next to each other on a track slide as one block",
      ),
      by: z
        .number()
        .int()
        .describe("Frames to move the clips; negative is earlier"),
    })
    .describe(
      "Slide clips between their neighbours: they move as one block, keeping their source in and out, while the clip that ends where the block starts and the clip that starts where it ends trim to follow, with those neighbours' linked partners, so nothing else moves. A gap beside the block shrinks or grows instead of a neighbour. Refused when a neighbour or its partner would run out of source or below one frame, a clip would cover or pass another, or a transition on a changed cut would no longer fit, saying how far it can go; and when a clip that is not named sits between named ones. To reorder without overwriting, use move with mode 'place'.",
    ),
  z
    .object({
      type: z.literal("link"),
      clipIds: z.array(clipId).min(2).max(10_000),
    })
    .describe(
      "Link two or more different clips so they select, move, trim and cut as one, as a video and its sound are. Link a B-roll shot to the sound effect placed under it, or moving the shot leaves the effect behind. Partners of clips already linked join the new group.",
    ),
  z
    .object({
      type: z.literal("unlink"),
      clipIds,
    })
    .describe(
      "Unlink clips from their partners so each edits alone. A partner left on its own is unlinked too.",
    ),
  z
    .object({
      type: z.literal("insert"),
      mode: z
        .enum(["place", "overwrite", "insert"])
        .default("place")
        .describe(
          "Defaults to place, which refuses overlaps. Unlike UI media drops, agents must explicitly choose overwrite to replace destination frames. insert splits and shifts participating tracks.",
        ),
      track: frame.describe(
        "Track index. Audio and voiceover go on an audio track, everything else on a video track; timeline_read gives each track's kind. An index with no track yet makes one of the right kind, and a higher video track draws over a lower one",
      ),
      at: frame,
      clip: z.discriminatedUnion("kind", [
        InsertClipSchema,
        InsertTitleSchema,
        InsertCompositionSchema,
        InsertAdjustmentSchema,
      ]),
      linkedAudio: z
        .object({
          id: clipId.optional(),
          track: frame
            .optional()
            .describe(
              "Audio track index for the sound. Overwrite replaces what is there; place and insert need room. Omit to route automatically.",
            ),
        })
        .optional()
        .describe(
          "Optional id and track for video's linked audio clip. Without a track, overwrite routes sound to the overwritten picture's linked audio track, refusing locked or multiple partner destinations. With no overwritten partner, use the first unlocked audio track that contains only linked picture sound and is free over the whole interval, creating one if needed; that fallback never cuts existing audio. place and insert also require room for the full interval after any ripple. Silent sources and clip.muted=true stay video-only.",
        ),
      ids: pieceIds,
    })
    .describe(
      'Add a media clip; a title with clip.kind "title": words on screen with a preset entrance and exit that stay on the clip\'s edges through every edit; a scene with clip.kind "composition": a host clip that plays another composition file of the project from its start; or an adjustment layer with clip.kind "adjustment": a layer on a video track whose region or grade applies to the picture below it while it plays.',
    ),
  z
    .object({
      type: z.literal("paste"),
      clipboardId: z
        .string()
        .min(1)
        .describe(
          "Snapshot id returned by timeline_copy, in this project and server session",
        ),
      at: frame,
      mode: z.enum(["overwrite", "insert", "restore"]).default("overwrite"),
      ids: pieceIds,
    })
    .describe(
      "Paste copied clips on their source tracks, preserving relative timing and links. Insert opens the entire copied span once. Restore opens it as a restored Script cut does: music and B-roll playing there play on instead of splitting.",
    ),
  z
    .object({
      type: z.literal("setClipsEnabled"),
      clipIds,
      enabled: z.boolean(),
    })
    .describe(
      "Turn the named clips on or off together. Disabled clips stay in place and are left out of playback and export. Include linked sound IDs to change them too.",
    ),
  z
    .object({
      type: z.literal("setClip"),
      clipId,
      ...clipAttributes,
      label: label.nullable().optional(),
      automation: z
        .object({
          volume: z
            .array(VolumePointSchema)
            .max(MAX_AUTOMATION_POINTS)
            .describe(
              "The whole volume envelope. Runs are straight unless a point uses shapeFrom. The first and last levels extend to the edges. [] removes the envelope",
            ),
        })
        .nullable()
        .optional()
        .describe(
          "Volume automation on a clip with sound, on top of its gain and fades. Replaces the volume envelope and keeps effect lanes. Null clears volume and effect automation while keeping speed automation",
        ),
      carve: CarveSettingsSchema.omit({ enabled: true })
        .extend({
          bands: z
            .array(
              z.object({
                freq: z.number().min(20).max(20_000),
                gainDb: z.number().min(-40).max(0),
                q: z.number().min(0.1).max(20),
              }),
            )
            .min(1)
            .max(6),
        })
        .optional()
        .describe(
          "Carve the clip under voices: these peaking cuts replace the ones an earlier carve wrote, and the settings are saved in data-fx-carve. audio_carve measures them",
        ),
      text: titleText
        .optional()
        .describe(
          "Replace a text element's words. Newlines become <br>; other whitespace collapses as HTML renders it. Refused for media, elements without text, and nested markup, uncertain multiline whitespace, or certain script writes by id. Other scripts can replace the saved words. Verify with timeline_view frames.",
        ),
      title: TitleEditSchema.optional().describe(
        "Change a Cutroom title's look or motion; omitted fields keep their values. Refused for clips that are not titles.",
      ),
      style: ElementStyleEditSchema.optional().describe(
        "Restyle any visual clip, written as inline CSS on its element. A Cutroom title takes only blend here; change the rest of its look with title: omitted fields keep their values, null removes one and hands it back to the composition's stylesheets. Text fields need an element clip, objectFit a video or image. Inline style draws over stylesheets but not over the composition's own animation of the same property.",
      ),
      background: BackgroundEditSchema.nullable()
        .optional()
        .describe(
          'Remove a video\'s background with {"mode":"remove"}, keep it with {"mode":"keep"} or null, or tighten the edge of a removed one with shrink and soften (0 to 8 source pixels). The matte is made after the edit lands: poll matte_status until it is ready before a render that needs the cutout.',
        ),
      enabled: z
        .boolean()
        .optional()
        .describe("False hides the clip from preview and render"),
      audioMuted: z
        .boolean()
        .optional()
        .describe(
          "True mutes a video's own sound and keeps its picture, gain, fades, effects and automation; false plays it again",
        ),
    })
    .describe(
      "Change clip properties. Null clears a property. x, y, scale, rotation and crop apply on top of authored CSS and transforms, and never move linked audio. The composition's own animation can override them, so check with timeline_view.",
    ),
  z
    .strictObject({
      type: z.literal("setClips"),
      clipIds,
      ...clipAttributes,
      style: ElementStyleEditSchema.pick({
        blend: true,
        mask: true,
      })
        .strict()
        .optional(),
    })
    .describe(
      "Apply the same picture or sound attributes to every named clip. Use setClip rules for each property. Include the IDs of linked sound clips to change their gain, fades or effects. The edit fails as a whole if a clip cannot take the change.",
    ),
  z
    .object({
      type: z.literal("setKeyframe"),
      clipId,
      property: z.enum(KEYFRAME_PROPERTIES),
      ...keyframePoint.shape,
    })
    .describe(
      "Add a keyframe on a clip's position, scale, rotation, crop or opacity, or change the one at that frame. The first keyframe turns the property's static value into keyframes. Keyframing scale or rotation on a clip with a static position keyframes the position too, at the same frame, so the two cannot drift. Values are in the static fields' units, and hold before the first keyframe and after the last.",
    ),
  z
    .strictObject({
      type: z.literal("setKeyframes"),
      clipId,
      property: z.enum(KEYFRAME_PROPERTIES),
      points: z
        .array(keyframePoint)
        .min(2)
        .max(MAX_KEYFRAMES)
        .refine(
          (points) =>
            new Set(points.map(({ frame }) => frame)).size === points.length,
          "Give each keyframe once.",
        ),
    })
    .describe(
      "Add or change several keyframes on one property in the order given. Each point follows setKeyframe rules, with a distinct clip-local frame. Other keyframes stay in place.",
    ),
  z
    .object({
      type: z.literal("removeKeyframe"),
      clipId,
      property: z.enum(KEYFRAME_PROPERTIES),
      frame: keyframeFrame,
    })
    .describe(
      "Remove one keyframe. Removing a property's last keyframe leaves its value as the static value.",
    ),
  z
    .strictObject({
      type: z.literal("removeKeyframes"),
      clipId,
      property: z.enum(KEYFRAME_PROPERTIES),
      frames: keyframeFrames,
    })
    .describe(
      "Remove several existing keyframes on one property. If none remain, the last frame listed sets the static value.",
    ),
  z
    .object({
      type: z.literal("moveKeyframe"),
      clipId,
      property: z.enum(KEYFRAME_PROPERTIES),
      frame: keyframeFrame,
      to: keyframeFrame.describe(
        "Clip-local frame inside the clip, without a keyframe of the same property",
      ),
    })
    .describe("Retime one keyframe, keeping its value and ease."),
  z
    .object({
      type: z.literal("moveKeyframes"),
      clipId,
      property: z.enum(KEYFRAME_PROPERTIES),
      frames: keyframeFrames,
      by: z.number().int(),
    })
    .refine(
      ({ frames, by }) =>
        frames.every((frame) => keyframeFrame.safeParse(frame + by).success),
      "A keyframe would move past the allowed range.",
    )
    .describe(
      "Move several keyframes of one property together by a signed number of frames. Give their original clip-local frames. Each destination must be in the clip and clear of keyframes that stay.",
    ),
  z
    .object({
      type: z.literal("recordMove"),
      clipId,
      points: z
        .array(z.object({ frame: keyframeFrame, x: offset, y: offset }))
        .min(2)
        .max(100_000)
        .refine(
          (points) =>
            points.every(
              (point, index) =>
                index === 0 || point.frame > points[index - 1]!.frame,
            ),
          "Points are in frame order, one per frame.",
        )
        .describe(
          "The path: Position offsets in composition pixels at clip-local frames inside the clip, in frame order",
        ),
      tolerance: z
        .number()
        .min(0)
        .max(1_000)
        .default(2)
        .describe(
          "How far, in composition pixels, the saved motion may stray from a point. 0 keeps every bend",
        ),
    })
    .describe(
      "Move a clip along a path, as recording a drag on the picture does. Saves only the Position keyframes needed to stay within tolerance of every point, straight between them. They replace the Position keyframes from the first point's frame to the last's and leave the others.",
    ),
  z
    .object({
      type: z.literal("setTransition"),
      from: clipId.describe("The outgoing clip, ending at the cut"),
      to: clipId.describe(
        "The incoming clip, starting at the cut on the same track",
      ),
      transition: z
        .object({
          kind: TransitionSchema.shape.kind.default("dissolve"),
          duration: TransitionSchema.shape.duration,
          alignment: TransitionSchema.shape.alignment.default("center"),
        })
        .nullable()
        .describe("null removes the transition"),
      linked: z
        .boolean()
        .default(true)
        .describe(
          "False sets only this cut, leaving linked partners' cuts as they are",
        ),
    })
    .describe(
      "Set or remove the transition on a cut between two video, image, audio or composition clips. Linked partners meeting at the same cut get it too, unless linked is false. The outgoing clip needs media past its out point and the incoming clip before its in point; a length that does not fit is refused with the longest that does. A transition owns its audio edge fades. Trims keep it on the cut and shorten it to fit; moving a clip away or deleting one removes it.",
    ),
  z
    .object({
      type: z.literal("setTransitions"),
      cuts: z
        .array(
          z.object({
            from: clipId,
            to: clipId,
            transition: TransitionSchema,
          }),
        )
        .max(MAX_REMOVE_RANGES),
      fades: z
        .array(
          z.object({
            clipId,
            fadeIn: frames.optional(),
            fadeOut: frames.optional(),
          }),
        )
        .max(MAX_REMOVE_RANGES)
        .default([])
        .describe(
          "Fade lengths in frames to add on clip edges without a transition, applied after the cuts",
        ),
    })
    .refine(
      ({ cuts, fades }) => cuts.length > 0 || fades.length > 0,
      "Give at least one cut or fade.",
    )
    .describe(
      "Set transitions on several explicit cuts, and fades on several clip edges, in one pass. Each cut must be on one track, and each transition must fit exactly. To choose default transitions between selected clips and skip cuts without handles, use timeline_add_transitions.",
    ),
  z
    .strictObject({
      type: z.literal("setPlaybackRate"),
      clipIds,
      playbackRate,
    })
    .describe(
      "Set a constant speed on several shots. Each linked group follows its first named clip once, in the order given. The ripple and overlay rules are the same as setTiming. Pass clip IDs in timeline order for a continuous sequence.",
    ),
  z
    .object({
      type: z.literal("setTiming"),
      clipId,
      playbackRate: playbackRate.optional(),
      mediaStart: z.number().nonnegative().optional(),
      linked: z
        .boolean()
        .optional()
        .describe("false leaves linked partners as they are"),
    })
    .describe(
      "Set the constant speed or source in (seconds) of a clip and its linked partners. Speed preserves the source span to the nearest timeline frame, resizes the clips, and ripples following time on participating tracks, except that a clip over a video or scene on a lower track resizes in place when it has room; a faster ripple that would remove a whole clip on any track is refused, so lift or remove it first. A source in edit alone keeps duration. A speed ramp takes setSpeed. Refuses non-media clips, compositions (captions included) or insufficient source media; a composition already off 100% can only reset to 1, and not when that would shorten it.",
    ),
  z
    .object({
      type: z.literal("setSpeed"),
      clipId,
      speed: playbackRate
        .optional()
        .describe(
          "A constant speed with no points. On a constant clip it is setTiming.playbackRate, which resizes and ripples, or resizes in place over a video or scene; on a ramp it replaces the points and keeps the clip's length",
        ),
      points: z
        .array(
          z.object({
            frame: z
              .number()
              .min(-1_000_000)
              .max(1_000_000)
              .overwrite((value) => Math.round(value * 1e3) / 1e3)
              .describe("Clip-local frame, 0 is the clip's first frame"),
            speed: playbackRate,
            ease: z
              .enum(KEYFRAME_EASES)
              .optional()
              .describe(
                "Shapes the change to the next point. Omitted keeps a custom shape already on a point at this frame, else linear",
              ),
          }),
        )
        .min(1)
        .max(MAX_AUTOMATION_POINTS)
        .optional()
        .describe(
          "Replaces every point. Speeds are multipliers that change on a log scale to the next point as ease says, and hold before the first point and after the last",
        ),
      preset: z.enum(SPEED_PRESET_IDS).optional(),
      at: z
        .number()
        .int()
        .optional()
        .describe(
          "The clip-local frame slow-mo-hit aims at, from 0 to the clip's last frame. Defaults to the clip's middle. The picture stays at that frame, slowed",
        ),
      linked: z
        .boolean()
        .optional()
        .describe("false leaves linked partners as they are"),
    })
    .refine(
      ({ speed, points, preset }) =>
        [speed, points, preset].filter((value) => value !== undefined)
          .length === 1,
      "Give one of speed, points or preset.",
    )
    .describe(
      "Set a clip's speed: a constant, ramp points, or a preset, with its linked partners in one undo step. A ramp keeps the clip's length and first frame, so the source Out moves. Refuses a ramp that would run past the end of the source, naming the frame and the most speed the edited point can take. Compositions, captions included, take only speed 1, a reset.",
    ),
  z
    .object({
      type: z.literal("setTrack"),
      index: frame,
      name: z.string().max(200).nullable().optional(),
      locked: z.boolean().optional(),
      autoSelect: z.boolean().optional(),
      syncLock: z
        .boolean()
        .optional()
        .describe("Whether this track follows ripple edits on other tracks"),
      kind: z.enum(["video", "audio"]).optional(),
      role: AudioTrackRoleSchema.nullable()
        .optional()
        .describe(
          "Audio track role: dialogue, voiceover, music, or effects, or null to infer from clip kind. Refused on video tracks.",
        ),
      enabled: z.boolean().optional(),
      muted: z.boolean().optional(),
      solo: z.boolean().optional().describe(soloRule),
      volume: volume
        .optional()
        .describe(
          "Linear track gain on top of each clip's own, 0 for silence, 1 = 0 dB, up to +12 dB. Independent audio group stage in preview and export, up to +12 dB per stage. Clips already in an authored audio group are excluded; read trackGainWarning on each clip",
        ),
      fx: FxChainInputSchema.optional().describe(
        "Replace the track's audio effects, which process every clip on it together except those with trackGainWarning, as setClip.fx does for one clip",
      ),
    })
    .describe(
      "Create a track or change its name, role, lock, auto-select, sync lock, enable, mute, solo or gain. Role applies to audio tracks (dialogue, voiceover, music, effects, or null for auto). Mute covers all sound on the track, including embedded video audio. Gain excludes clips with trackGainWarning. Solo selects audio tracks and affects preview and export.",
    ),
  z
    .object({
      type: z.literal("routeAudioGroup"),
      clipIds,
      group: z
        .union([
          z.string().min(1),
          z.strictObject({
            label: z.string().trim().min(1).max(120),
            volume: volume.optional(),
          }),
          z.null(),
        ])
        .describe(
          "Pass an existing group ID, a new group with a label and optional linear gain, or null to return the clips to track mixing",
        ),
    })
    .describe(
      "Route the named clips with sound in one edit. A new group gets a generated ID and defaults to unity gain. This changes their audio bus, without moving clips or changing their clip gain, fades, or effects",
    ),
  z
    .object({
      type: z.literal("setAudioGroup"),
      group: z
        .string()
        .min(1)
        .optional()
        .describe("The bus id from timeline.authoredAudioGroups"),
      clipId: clipId
        .optional()
        .describe("Or a member clip, to set the bus it plays through"),
      expectedGroupId: z
        .string()
        .optional()
        .describe("With clipId, refuse if the clip was rerouted"),
      label: z.string().trim().min(1).max(120).optional(),
      volume: volume
        .optional()
        .describe("Linear bus gain, 1 = 0 dB, up to +12 dB"),
      muted: z.boolean().optional(),
      solo: z.boolean().optional().describe(soloRule),
      fx: FxChainInputSchema.optional().describe(
        "Replace the bus's effects, as setTrack.fx does a track's",
      ),
      automation: z
        .null()
        .optional()
        .describe("null clears the bus's automation lanes"),
    })
    .refine(
      ({ group, clipId }) => (group === undefined) !== (clipId === undefined),
      { message: "Name the bus with group or clipId, not both." },
    )
    .describe(
      "Change an authored audio bus: name, gain, mute, solo, effects, or clear its automation. Only the fields given change. Applies to every member together and refuses missing or source-restricted buses and any locked member track. Routing and clip settings are kept",
    ),
  z
    .object({
      type: z.literal("removeAudioGroup"),
      group: z.string().min(1),
    })
    .describe(
      "Delete an authored audio bus. Its members return to track mixing, keeping their gain, fades, effects and automation. Refuses a missing or source-restricted bus and locked member tracks",
    ),
  z
    .object({
      type: z.literal("setMaster"),
      volume: mainVolume
        .optional()
        .describe("Main gain, linear, after the effects: -60 to +12 dB"),
      fx: FxChainInputSchema.optional().describe(
        "Replace the master bus effects, which process the whole mix after every track, as setClip.fx does for one clip. Loudness normalization of the mix is a gain effect here",
      ),
    })
    .describe(
      "Set the gain or effects of Main, the master bus over the whole mix. To export at a loudness target without changing Main, pass loudness to export_start",
    ),
  z
    .object({
      type: z.literal("pasteGrade"),
      clipIds,
      grade: GradeSchema.nullable(),
    })
    .strict()
    .describe(
      "Replace the editable grades of the selected videos, images and adjustment layers with one clip's grade. Keeps each clip's additional source settings and their LUT. null resets the selected grades. One undo step",
    ),
  z
    .object({
      type: z.literal("setSourceGrade"),
      src: z
        .string()
        .min(1)
        .describe("Media path of a video or image clip, as clip.src has it"),
      grade: GradeEditSchema.nullable().describe(
        "Change the file's source grade, as setClip.grade changes a clip's grade: fields left out keep their values; null removes it, and clips without their own grade go ungraded. Check the picture with timeline_view.",
      ),
    })
    .describe(
      "Grade every video and image clip of one source file at once: the grade lives in one HyperFrames <hf-color-group> that every clip of the file joins, so clips added, pasted or split from the file take it too. A clip's own grade overrides it; setClip.grade null returns that clip to the source grade. One undo step",
    ),
  z
    .object({
      type: z.literal("setLook"),
      grade: GradeEditSchema.nullable().describe(
        "Change the timeline's look, as setClip.grade changes a clip's grade: fields left out keep their values; null removes the look. Check the picture with timeline_view.",
      ),
    })
    .describe(
      "Grade the whole timeline, titles included, after every track: the look always covers every frame, however clips are cut, moved or added. Use it rather than an adjustment layer for a grade over the whole timeline. To turn an adjustment layer into the look, send setLook with its grade, remove the layer and removeTrack its emptied track in one call",
    ),
  z
    .object({
      type: z.literal("setMotionBlur"),
      motionBlur: z.enum(["off", ...MOTION_BLUR_PRESETS]),
    })
    .describe(
      "Blur fast-moving elements along their path over the whole timeline, in playback and export. subtle is a 240 degree shutter, strong 720. A paused frame stays sharp, so timeline_view does not show it. Exports take longer while it is on. Replaces custom settings. Timelines only, not scenes",
    ),
  z
    .object({
      type: z.literal("removeTrack"),
      index: frame,
    })
    .describe(
      "Remove an unlocked empty track. Refuses occupied tracks; remove their clips first. Other track indices stay unchanged. Undo restores the track and its settings.",
    ),
  z
    .object({
      type: z.literal("setMarker"),
      id: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe("Omit to add a marker"),
      frame: frame.optional().describe("Required for a new marker"),
      duration: frame.optional(),
      name: label.optional(),
      note: z.string().max(20_000).optional(),
      color: MarkerColorSchema.optional().describe(
        "Ruler palette: blue/cyan = grey, green = green, purple = violet, pink/red = rose, yellow = teal",
      ),
    })
    .describe(
      "Add a marker, or change the given fields of an existing one; fields you omit keep their values. A new marker defaults to no duration, no name or note, and blue.",
    ),
  z.object({ type: z.literal("removeMarker"), id: z.string().min(1) }),
  z
    .object({
      type: z.literal("setVersions"),
      clipId,
      versions: VersionsSchema.describe(
        "Every version the clip holds, replacing any it had: scene clips take composition files, image clips take images, footage and sound take media files with source in points",
      ),
      active: versionIndex.default(0).describe("The version to show"),
    })
    .describe(
      "Give a clip versions to choose between. The clip keeps its place, length, look and keyframes. Only the active version plays. One undo step.",
    ),
  z.object({
    type: z.literal("addVersion"),
    clipId,
    version: VersionSchema.optional().describe(
      "Omit to copy the shown media version.",
    ),
    sourceSeconds: z
      .number()
      .nonnegative()
      .optional()
      .describe("Use a saved Source viewer In mark in seconds."),
  }),
  z.object({
    type: z.literal("renameVersion"),
    clipId,
    version: versionIndex,
    name: VersionNameSchema,
  }),
  z
    .object({
      type: z.literal("setVersion"),
      clipId,
      version: versionIndex,
    })
    .describe(
      "Show another of a clip's versions. Only the active version plays in preview and export. One undo step.",
    ),
  z
    .object({
      type: z.literal("keepVersion"),
      clipId,
      version: versionIndex
        .optional()
        .describe("The version to keep; omitted keeps the active one"),
    })
    .describe(
      "Keep one version and drop the others from the clip. Their files stay in the project. One undo step.",
    ),
  z
    .object({
      type: z.literal("setRange"),
      in: frame.nullable().optional(),
      out: frame.nullable().optional(),
    })
    .describe("Set or clear (null) the in and out points. Out is exclusive."),
  z
    .object({
      type: z.literal("setSource"),
      src: z.string().min(1).describe("The file, as its clips' src"),
      take: SourceSchema.shape.take.unwrap().nullable().optional(),
      role: SourceSchema.shape.role.unwrap().nullable().optional(),
      head: HeadBoxSchema.nullable().optional(),
    })
    .describe(
      "Set or clear (null) a source file's take, role and head box; fields you omit keep their values. A role needs a file with a picture. A file's pieces start on the Camera scene when it first gets a role, except pieces a scene cannot place, and are released when the role is cleared. Clips with a scene are placed again. When a role change leaves a take's camera on the lower of the two picture tracks that hold only its camera and screen, the two tracks trade pieces.",
    ),
  z
    .object({
      type: z.literal("setScene"),
      from: frame,
      to: frames,
      scene: z.enum(SCENES).nullable(),
      ids: pieceIds,
    })
    .refine(({ from, to }) => to > from, "to must be after from.")
    .describe(
      "Set the picture layout of synced camera and screen video (side puts the screen above the camera in a portrait frame) on unlocked tracks from frame from to frame to (exclusive), without cutting media. null freezes the current placement and visibility there. Without the other linked angle, the available angle shows full frame.",
    ),
]);

/** The most commands one timeline edit carries. */
export const MAX_BATCH_COMMANDS = 1_000;

export const CommandBatchSchema = z.object({
  noteId: z
    .string()
    .min(1)
    .optional()
    .describe(
      "The claimed review note this edit addresses; required when several notes are claimed",
    ),
  composition: z.string().min(1).default("index.html"),
  commands: z.array(CommandSchema).min(1).max(MAX_BATCH_COMMANDS),
  expectedRevision: z
    .string()
    .min(1)
    .describe(
      "Revision from the last read or edit of this project and composition. Stale or mismatched revisions are refused.",
    ),
  label: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe(
      "Optional edit label, limited to 120 characters. Agent labels are shown as attributed text alongside the factual summary derived from the commands.",
    ),
});

export const ClipEditSchema = z.object({
  id: z.string(),
  clipId: z.string().nullable(),
  composition: z.string(),
  label: z.string(),
  batchLabels: z.array(z.string()).optional(),
  /** Where the change is on the timeline, for an edit that names a frame rather than clips. */
  frame: z.number().int().nonnegative().optional(),
  by: z.enum(["human", "agent"]),
  agentName: z.string().optional(),
  at: z.string(),
  accepted: z.boolean(),
  historyId: z.string().optional(),
  resolution: z.enum(["owner", "source"]).optional(),
  /** The review notes an agent made this edit for, when it was answering any. */
  noteIds: z.array(z.string()).optional(),
});

export const TAB_ORIGIN_HEADER = "x-cutroom-tab-origin";
export const GROUPED_EDIT_HEADER = "x-cutroom-grouped-edit";
/** Marks a root command whose caller reads the saved timeline if it loses the response. */
export const TIMELINE_SAVE_ECHO_HEADER = "x-cutroom-timeline-save-echo";
/** On a command batch's answer: what the edit did, naming its clips, URI-encoded. */
export const EDIT_SUMMARY_HEADER = "x-cutroom-edit-summary";
export const EDIT_WARNING_HEADER = "x-cutroom-edit-warning";
export const EDIT_HISTORY_HEADER = "x-cutroom-history-entry";
/** The editor needs Undo/Redo controls and entry IDs, without the file details. */
export const EDITOR_HISTORY_HEADER = "x-cutroom-editor-history";
export const TabOriginSchema = z.uuid();

export const AnimationLeftBehindSchema = z.object({
  clipId,
  label: z.string(),
});
export type AnimationLeftBehind = z.infer<typeof AnimationLeftBehindSchema>;
export const AnimationFeedbackSchema = z.object({
  origin: TabOriginSchema.nullable(),
  revision: z.string().min(1),
  composition: z.string(),
  clips: z.array(AnimationLeftBehindSchema),
});

export type AnimationFeedback = z.infer<typeof AnimationFeedbackSchema>;

export const RippleCutsSchema = z.array(
  z.object({
    track: z.number().int().nonnegative(),
    name: z.string(),
    count: z.number().int().positive(),
    framesRemoved: z.number().int().nonnegative(),
  }),
);
export type RippleCut = z.infer<typeof RippleCutsSchema>[number];

/** A place a pending agent ripple closed, and what it took out. */
export const AgentMarkSchema = z.object({
  frame,
  /** The edit's label, the agent's own words when it gave them. */
  label: z.string(),
  /** Frames the cut removed, for a ripple range delete or Script cut. */
  length: z.number().int().positive().optional(),
  /** Script words the cut removed, shortened past 60 characters. */
  words: z.string().optional(),
});
export type AgentMark = z.infer<typeof AgentMarkSchema>;
export const CutMarkSchema = AgentMarkSchema.omit({ label: true });
export type CutMark = z.infer<typeof CutMarkSchema>;

export const TimelineViewSchema = z.object({
  audioTail: z.object({ clipIds, pictureEnd: frame }).optional(),
  /** The clip this edit added over captions that would otherwise show, and their track. */
  coversCaptions: z.object({ clipId, track: frame }).optional(),
  notices: z.array(z.string()).optional(),
  rippleCuts: RippleCutsSchema.optional(),
  skippedClips: z
    .array(z.object({ clipId, label: label.nullable(), reason: z.string() }))
    .optional(),
  agentChanges: z.array(z.string()).optional(),
  agentMarks: z.array(AgentMarkSchema).optional(),
  clipEdits: z.array(ClipEditSchema).optional(),
  /** Active review entry keys for attributing outside edits without the full ledger. */
  reviewEntries: z.array(z.string()).optional(),
  composition: z.string(),
  revision: z.string(),
  timeline: TimelineSchema,
  size: z
    .object({ width: z.number().positive(), height: z.number().positive() })
    .optional(),
  /** The composition has a picture of its own besides its clips. */
  drawsOutsideClips: z.boolean().optional(),
});

const seconds = z.number().nonnegative();

/** Timeline state HTML cannot hold, stored per composition in `cutroom.json`. Times are seconds. */
export const TimelineSettingsSchema = z.object({
  tracks: z.array(
    TrackSchema.extend({
      syncLock: z.boolean().optional(),
      role: AudioTrackRoleSchema.nullable().optional(),
    }).transform(({ role, ...track }) => ({
      ...track,
      syncLock: track.syncLock ?? track.autoSelect,
      ...(track.kind === "audio" && role ? { role } : {}),
    })),
  ),
  markers: z.array(
    MarkerSchema.omit({ frame: true, duration: true }).extend({
      time: seconds,
      duration: seconds,
    }),
  ),
  range: z.object({ in: seconds.nullable(), out: seconds.nullable() }),
  soloAudioGroups: z
    .array(z.string())
    .default([])
    .describe("Soloed authored audio buses, by id"),
  sources: z.record(z.string(), SourceSchema).optional(),
  takenByRipple: takenByRipple.optional(),
});

export type Fps = z.infer<typeof FpsSchema>;
export type Clip = z.infer<typeof ClipSchema>;
export type Version = z.infer<typeof TimelineVersionSchema>;
export type Keyframes = z.infer<typeof KeyframesSchema>;
export type KeyframeProperty = (typeof KEYFRAME_PROPERTIES)[number];
export type NamedEase = (typeof KEYFRAME_EASES)[number];
export type KeyframeEase = z.infer<typeof KeyframeEaseSchema>;
export type ClipKind = z.infer<typeof ClipKindSchema>;
export type AudioTrackRole = z.infer<typeof AudioTrackRoleSchema>;
export type Track = z.infer<typeof TrackSchema>;
export type Marker = z.infer<typeof MarkerSchema>;
export type Timeline = z.infer<typeof TimelineSchema>;
export type AudioGroup = z.infer<typeof AudioGroupSchema>;
export type Main = z.infer<typeof MainSchema>;
export type InsertClip = z.infer<typeof InsertClipSchema>;
export type InsertTitle = z.infer<typeof InsertTitleSchema>;
export type InsertComposition = z.infer<typeof InsertCompositionSchema>;
export type InsertAdjustment = z.infer<typeof InsertAdjustmentSchema>;
export type Title = z.infer<typeof TitleSchema>;
export type Transition = z.infer<typeof TransitionSchema>;
export type TitleEdit = z.infer<typeof TitleEditSchema>;
export type Command = z.infer<typeof CommandSchema>;
export type ClipChanges = Omit<
  Extract<Command, { type: "setClip" }>,
  "type" | "clipId"
>;
export type CommandInput = z.input<typeof CommandSchema>;
export type CommandBatch = z.infer<typeof CommandBatchSchema>;
export type TimelineView = z.infer<typeof TimelineViewSchema>;
export type TimelineSettings = z.infer<typeof TimelineSettingsSchema>;

export const emptyTimelineSettings = (): TimelineSettings => ({
  tracks: [],
  markers: [],
  range: { in: null, out: null },
  soloAudioGroups: [],
});

/** Voiceover keeps its own identity while using the audio editing and rendering path. */
export const isAudioKind = (kind: ClipKind) =>
  kind === "audio" || kind === "voiceover";

/** Whether a fade on the clip can be heard. A scene may hold sound, and so may a silent clip's other takes. */
export const takesFade = (
  clip: Pick<Clip, "kind" | "hasAudio" | "captions" | "versionSilent">,
) =>
  clip.hasAudio ||
  !!clip.versionSilent ||
  isAudioKind(clip.kind) ||
  (clip.kind === "composition" && !clip.captions);
