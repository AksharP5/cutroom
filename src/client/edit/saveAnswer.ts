import { z } from "zod";
import {
  TimelineChangesSchema,
  TimelineViewSchema,
  type TimelineView,
} from "../../shared/timeline/schema";

const ChangedViewSchema = TimelineViewSchema.omit({ timeline: true }).extend({
  changes: TimelineChangesSchema,
});

/** A saved view in full, whether the server sent all of it or only what differs from `held`. */
export const savedViewSchema = (held: TimelineView | undefined) =>
  z
    .union([ChangedViewSchema, TimelineViewSchema])
    .transform((answer, context): TimelineView => {
      if (!("changes" in answer)) return answer;
      const { changes, ...view } = answer;
      const { order, changed, moved, ...timeline } = changes;
      const clips = new Map(
        [...(held?.timeline.clips ?? []), ...changed].map((clip) => [
          clip.id,
          clip,
        ]),
      );
      return {
        ...view,
        timeline: {
          ...timeline,
          clips: order.flatMap((id) => {
            const clip = clips.get(id);
            if (!clip) {
              context.addIssue({
                code: "custom",
                message: `The save names a clip the editor does not hold: ${id}`,
              });
              return [];
            }
            const start = moved[id];
            return start === undefined ? clip : { ...clip, start };
          }),
        },
      };
    });
