import { MAX_AUDIO_GAIN } from "@hyperframes/core/audio-gain";
import { z } from "zod";
import type { Clip } from "./timeline/schema";

export type EditFrame = { clipId: string; time: number };

/**
 * Scene layouts the playing page takes in place: each changed clip's layout attributes, and the
 * generated rules for each keyframes value they write after the rule all of them share.
 */
export const SceneLayoutUpdateSchema = z.object({
  clips: z.record(z.string(), z.record(z.string(), z.string().nullable())),
  base: z.string(),
  rules: z.record(z.string(), z.string()),
});
export type SceneLayoutUpdate = z.infer<typeof SceneLayoutUpdateSchema>;

export const PreviewRevisionSchema = z.object({
  source: z.string(),
  timeline: z.string(),
});
export type PreviewRevision = z.infer<typeof PreviewRevisionSchema>;
export const linkedVoice = (clip: Clip) =>
  clip.kind === "audio" &&
  !!clip.link &&
  clip.enabled &&
  !!clip.src &&
  /^assets\/[\w.-]+\.mkv$/i.test(clip.src) &&
  !!(clip.automation || clip.transitionIn || clip.transitionOut) &&
  !clip.fx.length &&
  !clip.versions &&
  (clip.volume === null || (clip.volume > 0 && clip.volume < 1));

export const attenuation = z
  .string()
  .refine((s) => Number(s) > 0 && Number(s) < 1 && String(Number(s)) === s);
export const AppliedSchema = PreviewRevisionSchema.extend({
  clip: z.object({ id: z.string(), level: attenuation }).nullable(),
});
export type Applied = z.infer<typeof AppliedSchema>;

const TrackGainsSchema = z.object({
  clip: z
    .object({
      id: z.string(),
      hf: z.string(),
      group: z.string(),
      src: z.string(),
      from: attenuation.nullable(),
      to: attenuation.nullable(),
      next: z.string(),
    })
    .optional(),
  compositions: z.array(z.string()),
  signature: z.string(),
  gains: z.array(
    z.object({
      id: z.string().min(1),
      volume: z.number().nonnegative().max(MAX_AUDIO_GAIN),
    }),
  ),
});
export const TrackGainPreviewSchema = TrackGainsSchema.extend({
  binding: z
    .object({
      page: z.string(),
      mix: TrackGainsSchema,
      before: PreviewRevisionSchema,
      expected: AppliedSchema.optional(),
      after: PreviewRevisionSchema,
    })
    .optional(),
  layout: SceneLayoutUpdateSchema.optional(),
});
export type TrackGainPreview = z.infer<typeof TrackGainPreviewSchema>;

export const PreviewStateSchema = z.object({
  adjustment: z.boolean().optional(),
  mixSignature: z.string().optional(),
  audioPending: z.boolean().optional(),
  rampPrepared: z.boolean().optional(),
  ready: z.boolean(),
  root: z.boolean(),
  error: z.string().nullable(),
  width: z.number().positive().finite(),
  height: z.number().positive().finite(),
  fps: z.string().nullable(),
  time: z.number().nonnegative().finite(),
  playing: z.boolean(),
});
export type PreviewState = z.infer<typeof PreviewStateSchema>;

export const PlaybackClockSchema = z.object({
  source: z.literal("cutroom-preview"),
  type: z.literal("clock"),
  time: z.number().nonnegative().finite(),
  /** Absolute performance time, shared across the opaque iframe and editor. */
  at: z.number().nonnegative().finite(),
});
export type PlaybackClock = z.infer<typeof PlaybackClockSchema>;

/** How many frames past the requested one the preview had reached when playback stopped. */
export const StoppedLaterSchema = z.object({
  source: z.literal("cutroom-preview"),
  type: z.literal("stopped-later"),
  id: z.string(),
  frames: z.number().int().positive(),
});

export const PreviewUnloadedSchema = z.object({
  source: z.literal("cutroom-preview"),
  type: z.literal("unloaded"),
});

export const RampAudioFailedSchema = z.object({
  source: z.literal("cutroom-preview"),
  type: z.literal("ramp-audio-failed"),
});

const FiniteSchema = z.number().finite();
/** A clip's own box as it is turned, scaled and skewed onto the picture. */
export const PicturePlaneSchema = z.object({
  /** The box's centre, in composition pixels. */
  x: FiniteSchema,
  y: FiniteSchema,
  /** The clip's own pixels to composition pixels, as CSS `matrix()` orders them: a, b, c, d. */
  matrix: z.tuple([FiniteSchema, FiniteSchema, FiniteSchema, FiniteSchema]),
  /** The box in the clip's own pixels. */
  width: z.number().positive().finite(),
  height: z.number().positive().finite(),
  /** The empty bars beside a fitted picture, in the clip's own pixels: at the sides, and above and below. */
  bars: z.tuple([z.number().nonnegative(), z.number().nonnegative()]),
});
export type PicturePlane = z.infer<typeof PicturePlaneSchema>;

/** A clip's box in composition pixels, as the preview lays it out at the shown frame. */
export const PictureBoxSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().positive().finite(),
  height: z.number().positive().finite(),
  /** Left out for a clip with no box of its own, or one turned out of the picture's plane. */
  plane: PicturePlaneSchema.optional(),
  /**
   * The clip's Position as drawn here. Left out where a step of Position is not the same step
   * across the picture: under a zoom, or inside a layer that is itself scaled or turned.
   */
  offset: z.object({ x: FiniteSchema, y: FiniteSchema }).optional(),
});
export type PictureBox = z.infer<typeof PictureBoxSchema>;

/** Stands for the clip where an element of the composition is in none, as most of a scene's are. */
export const NO_CLIP = "cutroom-composition";

/** A place inside a scene: its position among the elements its file holds, and its tag to check. */
export const ScenePlaceSchema = z.object({
  index: z.number().int().nonnegative(),
  tag: z.string(),
});
export type ScenePlace = z.infer<typeof ScenePlaceSchema>;

/**
 * A clip under a point on the picture, or `NO_CLIP` and a part outside every clip. `painted` is
 * false where only its empty box is.
 */
export const PictureHitSchema = z.object({
  clipId: z.string(),
  painted: z.boolean(),
  /** The part of the clip drawn on top there, when it is not the clip itself. */
  part: z.object({ id: z.string(), box: PictureBoxSchema }).optional(),
  /** A script made what is drawn on top there, so the file does not hold it. */
  built: z.literal(true).optional(),
  /** What is drawn on top there, for a clip that plays a scene. */
  scene: ScenePlaceSchema.optional(),
  box: PictureBoxSchema,
});
export type PictureHit = z.infer<typeof PictureHitSchema>;

/** A clip drawn on the shown frame, and its box. */
export const ShownClipSchema = z.object({
  clipId: z.string(),
  box: PictureBoxSchema,
});
export type ShownClip = z.infer<typeof ShownClipSchema>;

/** The picture clips at a frame that draw nothing: a project path that is missing, or a web address. */
export const OfflinePicturesSchema = z.array(
  z.object({ track: z.string(), path: z.string(), web: z.boolean() }),
);
export type OfflinePictures = z.infer<typeof OfflinePicturesSchema>;

export const CompositionDiagnosticSchema = z.object({
  file: z.string(),
  message: z.string(),
});
export type CompositionDiagnostic = z.infer<typeof CompositionDiagnosticSchema>;
export const CompositionDiagnosticsSchema = z.object({
  source: z.literal("cutroom-preview"),
  type: z.literal("composition-errors"),
  diagnostics: z.array(CompositionDiagnosticSchema).max(20),
});

export const PreviewTimingSchema = z.object({
  structure: z.string(),
  revision: z.string(),
  clips: z.array(
    z.object({
      id: z.string(),
      values: z.record(
        z.enum([
          "data-start",
          "data-duration",
          "data-end",
          "data-media-start",
          "data-playback-start",
          "data-playback-rate",
        ]),
        z.string().nullable(),
      ),
      title: z
        .object({
          attributes: z.array(z.tuple([z.string(), z.string().nullable()])),
          // Decoded text nodes and plain breaks, retaining the compiler's break identities.
          text: z.array(
            z.union([z.string(), z.object({ br: z.string().nullable() })]),
          ),
        })
        .nullable(),
      /**
       * Where a clip that can be added or removed in place sits: its parent and the gap
       * between that parent's other nodes. Null for a clip that is part of the structure.
       */
      slot: z.string().nullable(),
      /** Hash of the clip's element without its timing and title values. */
      body: z.string().nullable(),
      /** The whitespace text just before the clip, which comes and goes with it. */
      space: z.string(),
      /**
       * The captions or scene host just before the clip's gap, when nothing else sits between
       * them, so a clip added to an otherwise empty gap goes right after it in place.
       */
      follows: z.string().optional(),
      /** The clip's served markup, for adding it to a loaded document. */
      html: z.string().nullable(),
    }),
  ),
  titleStyle: z.string().nullable(),
  /** Cutroom's track stacking rules, which gain a rule with a new track, so they are not structure. */
  trackStyle: z.string().nullable(),
  /** Cutroom's zoom stylesheet, which changes with a punch-in's timing, so it is not structure. */
  regionStyle: z.string().nullable(),
  /** The top-level composition's data-duration. */
  duration: z.string().nullable(),
  /** The look's data-duration, which follows the timeline's length, so it is not structure. */
  lookDuration: z.string().nullable(),
  /** A hash of each scene the page can swap in place, by name; its parts are not structure. */
  scenes: z.record(z.string(), z.string()),
});
export type PreviewTiming = z.infer<typeof PreviewTimingSchema>;

/** Where and how loud a sound plays, apart from its file, speed, track and effects. */
export const SOUND_ATTRIBUTES = [
  "data-start",
  "data-duration",
  "data-end",
  "data-media-start",
  "data-volume",
  "data-hidden",
  "data-cutroom-track-hidden",
  "data-automation",
  "data-fade-in",
  "data-fade-out",
  // A transition's crossfade is in the automation. These say which transition wrote it.
  "data-transition-in",
  "data-transition-in-duration",
  "data-transition-in-align",
  "data-transition-in-under",
  "data-transition-out",
  "data-transition-out-duration",
  "data-transition-out-align",
  "data-transition-out-under",
] as const;

/** Every sound a saved timeline plays at its top level, for a page that is playing an older one. */
export const PreviewSoundsSchema = z.object({
  /** The saved source this was read from, and the mix signature of a page playing these sounds. */
  version: z.string(),
  signature: z.string(),
  /** The mix of a page playing these sounds, when it then needs no replacement. */
  mix: TrackGainPreviewSchema.nullable(),
  sounds: z.array(
    z.object({
      id: z.string(),
      values: z.record(z.enum(SOUND_ATTRIBUTES), z.string().nullable()),
      /** The served markup without those values, for a page without this sound. */
      html: z.string(),
    }),
  ),
});
/** A sound the shown timeline plays, which its page may have elsewhere or not at all. Times in seconds. */
export interface ExpectedSound {
  id: string;
  /** The clip as saved, or one that sounds the same, whose place in the page this one copies. */
  like: string | undefined;
  start: number;
  duration: number;
  mediaStart: number;
  rate: number;
}
/** What the shown timeline plays near the playhead, up to a time in seconds. */
export interface ExpectedLine {
  sounds: readonly ExpectedSound[];
  until: number;
}
/** Stop a specific Play before the regular Pause reaches the preview. */
export interface EarlyPause {
  pause: string;
  play: string;
}
/** The scene layouts that take a page to a saved timeline that changed nothing else. */
export const PreviewScenesSchema = z.object({
  /** The saved source this was read from, and the mix signature of a page showing it. */
  version: z.string(),
  signature: z.string(),
  layout: SceneLayoutUpdateSchema,
});
export type PreviewScenes = z.infer<typeof PreviewScenesSchema>;

export type PreviewSounds = z.infer<typeof PreviewSoundsSchema>;
export type PreviewSound = PreviewSounds["sounds"][number];

export const PreviewReplySchema = z.object({
  source: z.literal("cutroom-preview"),
  id: z.string().optional(),
  state: PreviewStateSchema,
  /** Absolute performance time the state was read, shared across the opaque iframe and editor. */
  at: z.number().nonnegative().finite().optional(),
  error: z.string().optional(),
  hits: z.array(PictureHitSchema).optional(),
  boxes: z.array(ShownClipSchema).optional(),
  /** The part at a place asked for, or null when the page holds none there. */
  part: z.object({ clipId: z.string(), id: z.string() }).nullable().optional(),
  timingRevision: z.string().optional(),
  timingScenes: z.record(z.string(), z.string()).optional(),
  mixApplied: z.boolean().optional(),
  diagnostics: z.array(CompositionDiagnosticSchema).max(20).optional(),
});

export const PREVIEW_FRAME_TIMEOUT =
  "The preview did not draw the frame in time.";

/** How long a paused preview can apply new timing before the viewer reloads. */
export const PREVIEW_TIMING_TIMEOUT_MS = 5_000;
/** Asks for a preview page in a browser process apart from pages opened without this. */
export const SEPARATE_PAGE_PARAM = "cutroom-separate";

export const PreviewFrameStatusSchema = z.object({
  source: z.literal("cutroom-preview"),
  type: z.literal("frame-status"),
  error: z.string().nullable(),
});

/** Whether a video waits for a piece of its editing proxy, so the picture lacks its frame. */
export const PreviewFootageSchema = z.object({
  source: z.literal("cutroom-preview"),
  type: z.literal("footage-pending"),
  pending: z.boolean(),
});

/** The computed styles of the observed clip or part, by CSS property, while the preview rests. */
export const ClipLookSchema = z.object({
  source: z.literal("cutroom-preview"),
  type: z.literal("clip-look"),
  clipId: z.string(),
  partId: z.string().nullable(),
  look: z.record(z.string(), z.string()),
});

export const ClipBoxSchema = z.object({
  source: z.literal("cutroom-preview"),
  type: z.literal("clip-box"),
  clipId: z.string(),
  /** Set when the box is this part's, not the whole clip's. */
  partId: z.string().nullable(),
  box: PictureBoxSchema.nullable(),
});

export const RuntimeStateSchema = z.object({
  source: z.literal("hf-preview"),
  type: z.literal("state"),
  currentTime: z.number().nonnegative().finite(),
  isPlaying: z.boolean(),
  buffering: z.boolean().default(false),
});

export const PreviewLevelsSchema = z.object({
  source: z.literal("cutroom-preview"),
  type: z.literal("levels"),
  playing: z.boolean(),
  l: z.number().nonnegative().finite(),
  r: z.number().nonnegative().finite(),
  /** Post-fader peaks by mixer strip: `track:<index>` or `bus:<id>`. */
  strips: z
    .record(
      z.string(),
      z.object({
        l: z.number().nonnegative().finite(),
        r: z.number().nonnegative().finite(),
      }),
    )
    .default({}),
  /** Linear gain an automation lane gives each automated bus now. */
  faders: z.record(z.string(), z.number().nonnegative().finite()).default({}),
});
export type PreviewLevels = z.infer<typeof PreviewLevelsSchema>;

export const PositionWarningSchema = z.object({
  source: z.literal("cutroom-preview"),
  type: z.literal("position-warning"),
  clipId: z.string(),
  time: z.number().nonnegative().finite(),
  /** The Transform properties the composition's own styles or animation replace here. */
  overridden: z.array(z.enum(["Position", "Scale", "Rotation", "Crop"])),
});

export type PositionWarning = z.infer<typeof PositionWarningSchema>;

export const PositionFoldSchema = z.object({
  source: z.literal("hf-preview"),
  type: z.literal("analytics"),
  event: z.literal("position_edit_fold_skipped"),
  properties: z.object({ hfId: z.string().nullable() }),
});

export const TextWarningSchema = PositionWarningSchema.extend({
  type: z.literal("text-warning"),
  text: z.string(),
  overridden: z.boolean(),
});
