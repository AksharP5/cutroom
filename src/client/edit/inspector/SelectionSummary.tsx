import { isTitle } from "../../../shared/timeline/title";
import { mergeRanges } from "../../../shared/timeline/apply";
import { REGION_NAMES } from "../../../shared/timeline/labels";
import type { Clip, Fps } from "../../../shared/timeline/schema";
import { formatTimecode } from "../../../shared/timeline/timecode";
import { TimecodeText } from "../../components/TimecodeText";

export function SelectionSummary({ clips, fps }: { clips: Clip[]; fps: Fps }) {
  if (!clips.length) return null;
  const kinds = new Map<string, number>();
  for (const clip of clips) {
    const kind = clip.adjustment
      ? clip.region
        ? REGION_NAMES[clip.region.effect].toLowerCase()
        : "adjustment"
      : isTitle(clip)
        ? "title"
        : clip.kind === "element"
          ? "text"
          : clip.kind;
    kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
  }
  const ranges = mergeRanges(
    clips.map(({ start, duration }) => [start, start + duration]),
  );
  const start = ranges[0][0];
  const end = ranges.at(-1)![1];
  const length = ranges.reduce((sum, [from, to]) => sum + to - from, 0);
  const time = (frame: number) => (
    <time>
      <TimecodeText timecode={formatTimecode(frame, fps)} />
    </time>
  );
  return (
    <section className="inspector-section">
      <dl className="inspector-facts">
        <dt>Types</dt>
        <dd className="inspector-selection-types">
          {[...kinds].map(([kind, count]) => `${count} ${kind}`).join(", ")}
        </dd>
        <dt>Span</dt>
        <dd>
          {time(start)} <span className="inspector-range-join">to</span>{" "}
          {time(end - 1)}
        </dd>
        <dt>Total length</dt>
        <dd>{time(length)}</dd>
      </dl>
    </section>
  );
}
