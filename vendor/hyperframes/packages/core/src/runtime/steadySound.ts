// Added by Cutroom to decide whether a saved edit leaves what is heard now unchanged.
import { fadeGain, readElementFades } from "../audioFade.js";
import {
  HF_AUDIO_AUTOMATION_ATTR,
  parseAutomation,
  sampleAutomationLane,
  VOLUME_TARGET,
} from "../audioAutomation.js";
import { elementVolumeLaneGain } from "./audioAutomationVolume.js";
import { parseStrictFiniteTimingNumber, readMediaStart } from "./playbackRate.js";

type Attributes = Pick<Element, "getAttribute">;
const SAMPLES = 25;
const SAME_GAIN = 1e-4;
const SAME_SECONDS = 1e-6;

const windowOf = (el: Attributes) => {
  const start = parseStrictFiniteTimingNumber(el.getAttribute("data-start") ?? undefined);
  const duration = parseStrictFiniteTimingNumber(el.getAttribute("data-duration") ?? undefined);
  return start == null || duration == null ? null : { start, end: start + duration };
};

/**
 * Whether a clip sounds the same before and after an edit from `from` until `until`. A clip added or
 * removed is null on that side. False when either side cannot be read.
 */
export function soundsSteady(
  before: Attributes | null,
  after: Attributes | null,
  from: number,
  until: number,
): boolean {
  if (until <= from) return true;
  const heard = (el: Attributes | null) => {
    if (!el) return null;
    const window = windowOf(el);
    if (!window) return undefined;
    return window.end > from && window.start < until ? window : null;
  };
  const old = heard(before);
  const next = heard(after);
  if (old === undefined || next === undefined) return false;
  if (!old || !next) return old === next;
  if (
    Math.abs(old.start - next.start) > SAME_SECONDS ||
    Math.abs(readMediaStart(before!) - readMediaStart(after!)) > SAME_SECONDS ||
    (Math.min(old.end, next.end) < until && Math.abs(old.end - next.end) > SAME_SECONDS)
  )
    return false;
  const gain = (el: Attributes, { start, end }: { start: number; end: number }, at: number) =>
    (elementVolumeLaneGain(el, at - start) ?? 1) *
    fadeGain(at - start, end - start, readElementFades(el));
  for (let i = 0; i <= SAMPLES; i += 1) {
    const at = from + ((until - from) * i) / SAMPLES;
    if (Math.abs(gain(before!, old, at) - gain(after!, next, at)) > SAME_GAIN) return false;
  }
  return true;
}

/**
 * Whether a clip's automation asks for the same from clip time `from` until `until`, so what is
 * already booked for it still holds. `after` may be a later piece of it, which starts `shift` seconds
 * into it.
 */
export function sameAutomation(
  before: Attributes,
  after: Attributes,
  from: number,
  until: number,
  shift = 0,
): boolean {
  const [old, next] = [before, after].map(
    (el) => el.getAttribute(HF_AUDIO_AUTOMATION_ATTR) ?? "",
  ) as [string, string];
  if (old === next && (!shift || !old)) return true;
  try {
    const [a, b] = [old, next].map((raw) => (raw ? parseAutomation(raw).lanes : [])) as [
      ReturnType<typeof parseAutomation>["lanes"],
      ReturnType<typeof parseAutomation>["lanes"],
    ];
    const others = (lanes: typeof a) =>
      JSON.stringify(lanes.filter(({ target }) => target !== VOLUME_TARGET));
    if (others(a) !== others(b) || (shift && others(a) !== "[]")) return false;
    const volume = [a, b].map((lanes) =>
      lanes.find(({ target, points }) => target === VOLUME_TARGET && points.length > 0),
    );
    // Between two neighbouring keyframes of either lane, both follow one curve each.
    const edges = [
      from,
      until,
      ...volume.flatMap((lane, i) => lane?.points.map(({ t }) => t + (i ? shift : 0)) ?? []),
    ]
      .filter((t) => t >= from && t <= until)
      .sort((x, y) => x - y);
    return edges.slice(1).every((end, i) => {
      const start = edges[i]!;
      return [0.001, 0.25, 0.5, 0.75, 0.999].every((part) => {
        const at = start + (end - start) * part;
        const [x, y] = volume.map((lane, i) =>
          lane ? sampleAutomationLane(lane, i ? at - shift : at) : 1,
        );
        return Math.abs(x! - y!) <= SAME_GAIN;
      });
    });
  } catch {
    return false;
  }
}
