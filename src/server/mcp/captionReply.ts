import { z } from "zod";
import { CaptionsViewSchema } from "../../shared/captions";
import type { CaptionsRange, CaptionsView } from "../../shared/captions";

/**
 * Captions read without a range list their lines while those stay under this, about seven minutes
 * of speech. A 22-minute video's came to 53 KB, most of it word IDs.
 */
const LINES_BUDGET = 16 * 1024;

function withoutLongLines(view: CaptionsView) {
  const {
    cues,
    layout: { lines, ...layout },
    ...rest
  } = view;
  if (Buffer.byteLength(JSON.stringify([cues, lines])) <= LINES_BUDGET)
    return view;
  return {
    ...rest,
    layout,
    lineCount: cues.length,
    linesLeftOut: `The ${cues.length} lines run from ${cues[0]?.start ?? 0} to ${cues.at(-1)?.end ?? 0} seconds. Read some with captions_list, transcriptId, from and to.`,
  };
}

/** `captions_list` for an agent: lines past the budget come only for the seconds it asks for. */
export function captionsReply(result: unknown, { from, to }: CaptionsRange) {
  const { captions } = z
    .object({ captions: z.array(CaptionsViewSchema) })
    .parse(result);
  const ranged = from !== undefined || to !== undefined;
  return { captions: ranged ? captions : captions.map(withoutLongLines) };
}

export const captionsEdited = (result: unknown) => {
  const view = CaptionsViewSchema.nullable().parse(result);
  return view && withoutLongLines(view);
};
