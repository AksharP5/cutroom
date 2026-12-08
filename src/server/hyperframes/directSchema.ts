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
/** A run drawn from one source, optionally with a managed title over it. */
const SourceSegmentSchema = z.object({
  kind: z.literal("source"),
  start: frame,
  end: frame,
  /** Project-relative source path, as the clip's `src` names it. */
  src: z.string().min(1),
  /** The authored in-point and its timeline anchor, even when a range starts later. */
  mediaStart: z.number().nonnegative(),
  title: z.string().optional(),
  clipStart: frame.optional(),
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
  /** Lower-track composite grades, applied after placement, in track order. */
  adjustments: z.array(GradeSchema).optional(),
  /** Grades on tracks above the title, applied to the footage and title together, in track order. */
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
export type Placement = z.infer<typeof PlacementSchema>;
export type DirectPlan = z.infer<typeof DirectPlanSchema>;

export type CaptureSegment = z.infer<typeof CaptureSegmentSchema>;

export type DirectPlanRefusal = { reason: string; captures?: CaptureSegment[] };

/** Render one transparent span even when a title continues across a source cut. */
export function foregroundSpans(segments: DirectPlan["segments"]) {
  const spans: (DirectPlan["frames"] & { title: string })[] = [];
  for (const segment of segments) {
    if (segment.kind !== "source" || segment.title === undefined) continue;
    const previous = spans.at(-1);
    if (previous?.title === segment.title && previous.end === segment.start)
      previous.end = segment.end;
    else
      spans.push({
        start: segment.start,
        end: segment.end,
        title: segment.title,
      });
  }
  return spans;
}
