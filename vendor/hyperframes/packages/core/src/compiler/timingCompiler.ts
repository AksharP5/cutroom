// Modified by Cutroom to read each opening tag once when compiling media timing.
/**
 * Timing Compiler
 *
 * Shared, pure HTML compilation that normalizes timing attributes.
 * Works in both Node.js and browser without a DOM.
 *
 * Guarantees every timed element gets:
 * - id on media elements when missing
 * - data-end (computed from data-start + data-duration when possible)
 * - data-has-audio on <video> elements (false for muted visual-only videos)
 *
 * For elements without data-duration (e.g. videos relying on source duration),
 * this compiler identifies them as "unresolved" so the caller can provide
 * durations via an environment-specific resolver (ffprobe, el.duration, etc.)
 * and call injectDurations() to complete the compilation.
 *
 * Relative `data-start` (`intro`, `intro + 0.5`) is not numeric — leave
 * `data-end` off so extract can resolve the id-ref later.
 */

import { scanHtmlOpeningTags, decodeAuthoredAttribute } from "@hyperframes/parsers";
import type { HtmlOpeningTagSpan } from "@hyperframes/parsers";
import { parseNumeric } from "@hyperframes/parsers/composition-contract";
import {
  parseStrictFiniteTimingNumber,
  readElementRateSpec,
  readMediaStart,
} from "../runtime/playbackRate.js";
import type { RateSpec } from "../speedRamp.js";
// ── Types ────────────────────────────────────────────────────────────────

export interface UnresolvedElement {
  id: string;
  tagName: string;
  src?: string;
  start: number;
  end?: number;
  duration?: number;
  mediaStart: number;
  playbackRate: RateSpec;
  compositionSrc?: string;
}

export interface ResolvedDuration {
  id: string;
  duration: number;
}

export interface ResolvedMediaElement {
  id: string;
  tagName: string;
  src?: string;
  start: number;
  duration: number;
  mediaStart: number;
  playbackRate: RateSpec;
  loop: boolean;
}

export interface CompilationResult {
  html: string;
  unresolved: UnresolvedElement[];
}

// ffprobe precision can differ slightly across local and CI media stacks, so
// avoid shortening authored audio for insignificant probe drift.
export const MEDIA_DURATION_CLAMP_EPSILON_SECONDS = 0.05;

export function shouldClampMediaDuration(declaredDuration: number, maxDuration: number): boolean {
  return declaredDuration > maxDuration + MEDIA_DURATION_CLAMP_EPSILON_SECONDS;
}

/**
 * Whether compilation should shorten an authored media slot to its source.
 *
 * Non-looping video intentionally keeps an explicit longer slot: browsers and
 * the render frame injector hold its final frame until that authored slot ends.
 * Audio has no frame to hold, so its slot remains bounded by playable source.
 */
export function shouldClampResolvedMediaDuration(
  tagName: ResolvedMediaElement["tagName"],
  declaredDuration: number,
  maxDuration: number,
): boolean {
  return tagName === "audio" && shouldClampMediaDuration(declaredDuration, maxDuration);
}

// ── Helpers ──────────────────────────────────────────────────────────────

function sourceAttribute(tag: string | HtmlOpeningTagSpan, name: string) {
  const span = typeof tag === "string" ? scanHtmlOpeningTags(tag)[0] : tag;
  return span?.attributes.find((attr) => attr.name === name);
}

function getAttr(tag: string | HtmlOpeningTagSpan, name: string): string | null {
  const attr = sourceAttribute(tag, name);
  return attr?.kind === "value" ? decodeAuthoredAttribute(attr.value) : null;
}

function tagAttrReader(tag: HtmlOpeningTagSpan): Pick<Element, "getAttribute"> {
  return { getAttribute: (name) => getAttr(tag, name) };
}

function hasAttr(tag: string | HtmlOpeningTagSpan, name: string): boolean {
  return sourceAttribute(tag, name) !== undefined;
}

function injectAttr(tag: string, attr: string, value: string): string {
  return tag.replace(/>$/, ` ${attr}="${value}">`);
}

function setAttr(tag: string, name: string, value: string): string {
  const attr = sourceAttribute(tag, name);
  if (!attr) return injectAttr(tag, name, value);
  return tag.slice(0, attr.start) + `${name}="${value}"` + tag.slice(attr.end);
}

/** Applies each tag's durations, in the order given, in one scan of the page however many there are. */
function applyDurationsById(
  html: string,
  resolutions: readonly ResolvedDuration[],
  apply: (tag: string, duration: number) => string,
): string {
  const durationsById = new Map<string, number[]>();
  for (const { id, duration } of resolutions) {
    const durations = durationsById.get(id);
    if (durations) durations.push(duration);
    else durationsById.set(id, [duration]);
  }
  const parts: string[] = [];
  let cursor = 0;
  for (const span of scanHtmlOpeningTags(html)) {
    if (!span.closed) continue;
    const attr = span.attributes.find((attr) => attr.name === "id");
    if (attr?.kind !== "value") continue;
    const durations = durationsById.get(decodeAuthoredAttribute(attr.value));
    if (!durations) continue;
    parts.push(
      html.slice(cursor, span.start),
      durations.reduce(apply, html.slice(span.start, span.end)),
    );
    cursor = span.end;
  }
  parts.push(html.slice(cursor));
  return parts.join("");
}

function mediaIdGenerator(spans: readonly HtmlOpeningTagSpan[]) {
  const reserved = new Set<string>();
  for (const span of spans) {
    if (!span.closed) continue;
    const id = getAttr(span, "id");
    if (id !== null) reserved.add(id);
  }
  const next = { video: 0, audio: 0 };
  return (name: keyof typeof next) => {
    let id: string;
    do {
      id = `hf-${name}-${next[name]++}`;
    } while (reserved.has(id));
    return id;
  };
}

function withDefaultTimingAttrs(tag: string, span: HtmlOpeningTagSpan, generateId: () => string) {
  let result = tag;
  let id = getAttr(span, "id");
  if (!id) {
    id = generateId();
    result = setAttr(result, "id", id);
  }
  let startStr = getAttr(span, "data-start");
  if (startStr === null) {
    result = injectAttr(result, "data-start", "0");
    result = injectAttr(result, "data-hf-auto-start", "");
    startStr = "0";
  }
  return { tag: result, id, start: parseNumeric(startStr) };
}

function compileTag(
  tag: string,
  span: HtmlOpeningTagSpan,
  generateId: () => string,
): { tag: string; unresolved: UnresolvedElement | null } {
  const defaults = withDefaultTimingAttrs(tag, span, generateId);
  let result = defaults.tag;
  let unresolved: UnresolvedElement | null = null;
  const { id, start } = defaults;
  // A relative start needs its referenced clip before we can know the end.
  if (!hasAttr(span, "data-end")) {
    const durationStr = getAttr(span, "data-duration");
    const duration = parseStrictFiniteTimingNumber(durationStr);
    if (duration != null) {
      if (start != null) {
        result = injectAttr(result, "data-end", String(start + duration));
      }
    } else {
      const attrs = tagAttrReader(span);
      unresolved = {
        id,
        tagName: span.name,
        src: getAttr(span, "src") ?? undefined,
        start: start ?? 0,
        mediaStart: readMediaStart(attrs),
        playbackRate: readElementRateSpec(attrs),
      };
    }
  }

  if (span.name === "video" && !hasAttr(span, "data-has-audio"))
    result = injectAttr(result, "data-has-audio", hasAttr(span, "muted") ? "false" : "true");

  return { tag: result, unresolved };
}

/**
 * Compile timing attributes in HTML.
 *
 * Phase 1 (static): Adds data-end where data-duration exists,
 * adds data-has-audio on videos.
 *
 * Returns the compiled HTML and a list of elements that could not be
 * resolved statically (missing data-duration). The caller should resolve
 * these via ffprobe / el.duration and call injectDurations().
 */
export function compileTimingAttrs(html: string): CompilationResult {
  const video: UnresolvedElement[] = [];
  const audio: UnresolvedElement[] = [];
  const compositions: UnresolvedElement[] = [];
  const spans = [...scanHtmlOpeningTags(html)];
  const nextId = mediaIdGenerator(spans);
  const parts: string[] = [];
  let cursor = 0;
  for (const match of spans) {
    if (!match.closed) continue;
    const { name, start, end } = match;
    if (name === "video" || name === "audio") {
      const result = compileTag(html.slice(start, end), match, () => nextId(name));
      if (result.unresolved) (name === "video" ? video : audio).push(result.unresolved);
      parts.push(html.slice(cursor, start), result.tag);
      cursor = end;
      continue;
    }
    if (name !== "div" && name !== "section") continue;
    if (!hasAttr(match, "data-start")) continue;
    if (hasAttr(match, "data-end") || hasAttr(match, "data-duration")) continue;

    const id = getAttr(match, "id");
    const compositionSrc = getAttr(match, "data-composition-src");
    if (id) {
      const startStr = getAttr(match, "data-start");
      compositions.push({
        id,
        tagName: "div",
        start: parseNumeric(startStr) ?? 0,
        mediaStart: 0,
        playbackRate: 1,
        compositionSrc: compositionSrc ?? undefined,
      });
    }
  }

  parts.push(html.slice(cursor));
  // Preserve probe order even when sound precedes picture in the file.
  return { html: parts.join(""), unresolved: [...video, ...audio, ...compositions] };
}

/**
 * Inject resolved durations into compiled HTML.
 *
 * For each resolved element, adds data-duration and data-end attributes.
 * Call this after resolving durations via ffprobe, el.duration, or
 * GSAP timeline queries.
 */
export function injectDurations(html: string, resolutions: ResolvedDuration[]): string {
  return applyDurationsById(html, resolutions, (tag, duration) => {
    let result = tag;

    // Add data-duration if missing
    if (parseStrictFiniteTimingNumber(getAttr(result, "data-duration")) == null) {
      result = setAttr(result, "data-duration", String(duration));
    }

    // Add data-end if missing. Skip relative id-refs.
    if (!hasAttr(result, "data-end")) {
      const start = parseNumeric(getAttr(result, "data-start"));
      if (start != null) {
        result = injectAttr(result, "data-end", String(start + duration));
      }
    }

    return result;
  });
}

/**
 * Extract video/audio elements that already have data-duration set.
 * Used by callers to validate declared durations against actual source durations.
 */
export function extractResolvedMedia(html: string): ResolvedMediaElement[] {
  const resolved: ResolvedMediaElement[] = [];

  for (const tag of scanHtmlOpeningTags(html)) {
    if (!tag.closed || (tag.name !== "video" && tag.name !== "audio")) continue;
    const id = getAttr(tag, "id");
    const durationStr = getAttr(tag, "data-duration");
    if (!id || durationStr === null) continue;

    const duration = parseStrictFiniteTimingNumber(durationStr);
    if (duration == null || duration <= 0) continue;

    const startStr = getAttr(tag, "data-start");
    const attrReader = tagAttrReader(tag);

    resolved.push({
      id,
      tagName: tag.name,
      src: getAttr(tag, "src") ?? undefined,
      start: parseNumeric(startStr) ?? 0,
      duration,
      mediaStart: readMediaStart(attrReader),
      playbackRate: readElementRateSpec(attrReader),
      loop: hasAttr(tag, "loop"),
    });
  }

  return resolved;
}

/**
 * Clamp existing data-duration and data-end on media elements.
 * For each resolution, replaces the declared duration with the clamped value
 * and recomputes data-end accordingly.
 */
export function clampDurations(html: string, clamps: ResolvedDuration[]): string {
  return applyDurationsById(html, clamps, (tag, duration) => {
    // Replace data-duration value
    if (hasAttr(tag, "data-duration")) tag = setAttr(tag, "data-duration", String(duration));

    const start = parseNumeric(getAttr(tag, "data-start"));
    if (start != null && hasAttr(tag, "data-end")) {
      tag = setAttr(tag, "data-end", String(start + duration));
    }

    return tag;
  });
}
