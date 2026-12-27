import type { RateSpec } from "@hyperframes/core/speed-ramp";
import { z } from "zod";
import {
  ExportCaptureNoteSchema,
  ExportRangeSchema,
} from "../../shared/export.ts";
import {
  BLEND_NAMES,
  CornersSchema,
  ElementStyleSchema,
} from "../../shared/timeline/elementStyle.ts";
import { MaskSchema } from "../../shared/timeline/mask.ts";
import { GradeSchema, VignetteSchema } from "../../shared/timeline/grade.ts";
import { RegionSchema } from "../../shared/timeline/region.ts";

const frame = z.number().int().nonnegative();
const edge = z.number().nonnegative();
/**
 * How Cutroom's inspector placed a clip that is not a plain full-frame copy: its Position offset,
 * Scale and Rotation about the frame's centre, an inset Crop of its box in CSS pixels, and
 * Opacity, which the browser applies in that order, with the box's rounded corners, the shadow it
 * casts and its blur.
 */
const PlacementSchema = z.object({
  x: z.number(),
  y: z.number(),
  scaleX: z.number().positive(),
  scaleY: z.number().positive(),
  /** Degrees, clockwise. */
  rotation: z.number(),
  crop: z.object({ top: edge, right: edge, bottom: edge, left: edge }),
  opacity: z.number().min(0).max(1),
  /** The radius of the box's corners, or of each, in CSS pixels. */
  radius: CornersSchema.optional(),
  shadow: ElementStyleSchema.shape.shadow,
  /** The Gaussian blur of the box with its shadow, in CSS pixels. */
  blur: z.number().positive().optional(),
  /**
   * The page colour drawn where the lowest picture leaves the frame uncovered or shows through, as
   * `#rrggbb`. Null when an unknown background lies beneath, so the lowest picture must cover the
   * frame, and on every picture above the lowest.
   */
  beneath: z
    .string()
    .regex(/^#[0-9a-f]{6}$/)
    .nullable(),
});
/** One clip's picture: its source, in-point, fit, placement, grade and zoom. */
const SourceLayerSchema = z.object({
  /** Project-relative source path, as the clip's `src` names it. */
  src: z.string().min(1),
  /** The authored in-point and its timeline anchor, even when a range starts later. */
  mediaStart: z.number().nonnegative(),
  /** The clip's constant speed or its ramp over clip time. Absent at normal speed. */
  playbackRate: z.custom<RateSpec>().optional(),
  /** A still image's fit and pixel size, which the server reads from the file once planned. */
  still: z
    .object({
      fit: z.enum(["contain", "cover", "fill"]),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      /** The file has transparency of its own, as a logo does. */
      translucent: z.literal(true).optional(),
      /** The plain PNG drawn in its place, when FFmpeg would show the file's own colours wrongly. */
      painted: z.string().optional(),
    })
    .optional(),
  /**
   * A video whose shape differs from the frame's: its pixel size, and the `object-fit` that places
   * it. Absent for one of the frame's own shape, which fills the frame however it fits.
   */
  shape: z
    .object({
      fit: z.enum(["contain", "cover", "fill"]),
      width: z.number().int().positive(),
      height: z.number().int().positive(),
    })
    .optional(),
  /** Absent for a plain full-frame clip, drawn as a straight copy of the source. */
  placement: PlacementSchema.optional(),
  /**
   * Where keyframes put the picture, in frame order and covering the run: from `start` to `end`,
   * these replace the same fields of its placement.
   */
  moves: z
    .array(
      PlacementSchema.pick({
        x: true,
        y: true,
        scaleX: true,
        scaleY: true,
        rotation: true,
        opacity: true,
      }).extend({ start: frame, end: frame }),
    )
    .min(1)
    .optional(),
  /** A prepared cutout keeps its alpha even when its box fills the frame. */
  cutout: z.literal(true).optional(),
  /** How the placed picture mixes with the pictures beneath it, which cover the frame. */
  blend: z.enum(BLEND_NAMES).optional(),
  /** The part of the placed picture that shows, in fractions of the clip's box. */
  clipMask: MaskSchema.optional(),
  /** The clip's colour grade, drawn as a 3D LUT baked from it before placement. */
  grade: GradeSchema.optional(),
  /** The clip's vignette, which darkens its whole picture after the grade and before placement. */
  ownVignette: VignetteSchema.optional(),
  /**
   * A zoom region's punch-in, in frame order and covering the run: from `start` to `end`, the
   * picture is scaled by `scale` about the frame's top left and moved by `x` and `y` pixels, as
   * the browser draws it. Only a full-frame video without placement is zoomed here.
   */
  zoom: z
    .array(
      z.object({
        start: frame,
        end: frame,
        scale: z.number().positive(),
        x: z.number(),
        y: z.number(),
      }),
    )
    .optional(),
  /**
   * A cross dissolve: this picture's opacity runs linearly from 0 at `start` to 1 across `frames`
   * frames (`in`), or from 1 at `start` to 0 (`out`), over the pictures beneath it, as the browser
   * draws it. Each keeps its own grade and placement; the adjustments grade the blend.
   */
  dissolve: z
    .object({
      start: frame,
      frames: z.number().int().positive(),
      edge: z.enum(["in", "out"]),
    })
    .optional(),
  /**
   * A dip through black, `frames` long from `start`: this picture's brightness runs linearly from 1
   * to 0 over the first half (`out`), or from 0 to 1 over the second (`in`). It draws only in that
   * half, as the browser hides it in the other.
   */
  dip: z
    .object({
      start: frame,
      frames: z.number().int().positive(),
      edge: z.enum(["in", "out"]),
    })
    .optional(),
});
/** One change to the finished picture: a blur or highlight box, or a grade over one. */
const FinishSchema = z.union([
  z.object({ grade: GradeSchema }),
  z.object({
    box: RegionSchema.pick({
      effect: true,
      box: true,
      blur: true,
      dim: true,
      area: true,
      radius: true,
      feather: true,
    }),
    /** The box's opacity on each frame from `start`, while it eases in or out. */
    fade: z
      .object({ start: frame, opacity: z.array(z.number().min(0).max(1)) })
      .optional(),
  }),
]);
/**
 * A run drawn from the sources: its top picture, any pictures beneath that still show, and the
 * overlays captured on their own layers above.
 */
const SourceSegmentSchema = SourceLayerSchema.extend({
  kind: z.literal("source"),
  start: frame,
  end: frame,
  vignette: VignetteSchema.optional(),
  /** One on the pictures alone, under the overlays. */
  underVignette: VignetteSchema.optional(),
  /** Captured overlay ids, and the cutouts and stills between and above them, in paint order. */
  overlays: z
    .array(
      z.union([z.string(), SourceLayerSchema.extend({ clipStart: frame })]),
    )
    .min(1)
    .optional(),
  clipStart: frame.optional(),
  /**
   * The pictures beneath the top one that still show, bottom-up, each placed over the ones before
   * it. At most one picture in the run fades.
   */
  under: z
    .array(SourceLayerSchema.extend({ clipStart: frame }))
    .min(1)
    .max(3)
    .optional(),
  /** Lower-track composite grades, applied after placement, in track order. */
  adjustments: z.array(GradeSchema).optional(),
  /** Grades on tracks above the overlays, applied to the footage and overlays together, in track order. */
  overTitle: z.array(GradeSchema).optional(),
  /** Blur and highlight boxes under the overlays, and the grades above them, in track order. */
  underFinish: z.array(FinishSchema).min(1).optional(),
  /** Those over the whole frame, after its vignette. */
  finish: z.array(FinishSchema).min(1).optional(),
});
/** A run of frames the browser draws. */
const CaptureSegmentSchema = ExportCaptureNoteSchema.extend({
  kind: z.literal("capture"),
});
export const DirectPlanSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  /** Frames in the whole composition, which the audio mix needs even for a range. */
  durationFrames: z.number().int().positive(),
  frames: ExportRangeSchema,
  /** In frame order, covering the range. At least one draws from a source. */
  segments: z
    .array(
      z.discriminatedUnion("kind", [SourceSegmentSchema, CaptureSegmentSchema]),
    )
    .min(1),
});
export type SourceSegment = z.infer<typeof SourceSegmentSchema>;
export type SourceLayer = z.infer<typeof SourceLayerSchema>;
export type Finish = z.infer<typeof FinishSchema>;
export type FinishBox = Extract<Finish, { box: unknown }>["box"];
export type Placement = z.infer<typeof PlacementSchema>;
export type DirectPlan = z.infer<typeof DirectPlanSchema>;

export type CaptureSegment = z.infer<typeof CaptureSegmentSchema>;

export type DirectPlanRefusal = { reason: string; captures?: CaptureSegment[] };

/** Render one transparent span per overlay, even when it continues across a source cut. */
export function foregroundSpans(segments: DirectPlan["segments"]) {
  const spans: (DirectPlan["frames"] & { overlay: string })[] = [];
  for (const segment of segments) {
    if (segment.kind !== "source") continue;
    for (const overlay of segment.overlays ?? []) {
      if (typeof overlay !== "string") continue;
      const previous = spans.findLast((span) => span.overlay === overlay);
      if (previous?.end === segment.start) previous.end = segment.end;
      else spans.push({ start: segment.start, end: segment.end, overlay });
    }
  }
  return spans;
}
