import { z } from "zod";
import {
  ExportCaptureNoteSchema,
  ExportRangeSchema,
} from "../../shared/export.ts";
import { GradeSchema } from "../../shared/timeline/grade.ts";

const frame = z.number().int().nonnegative();
const edge = z.number().int().nonnegative();
/**
 * How Cutroom's inspector placed a clip that is not a plain full-frame copy: its Position offset,
 * Scale and Rotation about the frame's centre, an inset Crop of its box in whole pixels, and
 * Opacity, which the browser applies in that order.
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
  /**
   * The page colour drawn where the clip leaves the frame uncovered or shows through, as
   * `#rrggbb`. Null when other clips or an unknown background lie beneath, so the clip must cover
   * the frame.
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
  /** A still image's fit and pixel size, which the server reads from the file once planned. */
  still: z
    .object({
      fit: z.enum(["contain", "cover", "fill"]),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
    })
    .optional(),
  /** Absent for a plain full-frame clip, drawn as a straight copy of the source. */
  placement: PlacementSchema.optional(),
  /** The clip's colour grade, drawn as a 3D LUT baked from it before placement. */
  grade: GradeSchema.optional(),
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
});
/** A run drawn from one source, optionally under overlays captured on their own layers. */
const SourceSegmentSchema = SourceLayerSchema.extend({
  kind: z.literal("source"),
  start: frame,
  end: frame,
  /** The ids of the clips drawn over the picture, each a transparent layer, in track order. */
  overlays: z.array(z.string()).min(1).optional(),
  clipStart: frame.optional(),
  /**
   * A cross dissolve between this picture and the covering clip beneath it, drawn as the browser
   * draws it: this picture's opacity runs linearly from 0 at `start` to 1 across `frames` frames
   * (`in`), or from 1 at `start` to 0 (`out`), over the one beneath. Each keeps its own grade and
   * placement; the adjustments grade the blend.
   */
  dissolve: z
    .object({
      under: SourceLayerSchema.extend({ clipStart: frame }),
      start: frame,
      frames: z.number().int().positive(),
      edge: z.enum(["in", "out"]),
    })
    .optional(),
  /** Lower-track composite grades, applied after placement, in track order. */
  adjustments: z.array(GradeSchema).optional(),
  /** Grades on tracks above the overlays, applied to the footage and overlays together, in track order. */
  overTitle: z.array(GradeSchema).optional(),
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
      const previous = spans.findLast((span) => span.overlay === overlay);
      if (previous?.end === segment.start) previous.end = segment.end;
      else spans.push({ start: segment.start, end: segment.end, overlay });
    }
  }
  return spans;
}
