import { parseFpsWithDefault } from "@hyperframes/core";
import { ensureHfIds } from "@hyperframes/parsers/hf-ids";
import {
  dropCssRulesForId,
  duplicateCssRulesForId,
  findTargetElement,
  parseSourceDocument,
} from "@hyperframes/studio-server";
import type {
  CutWords,
  Transcript,
  TranscriptWord,
} from "../../shared/project";
import { HttpError } from "../../shared/errors";
import { canonicalSeconds } from "../../shared/timeline/apply";
import { LOOK_ATTRIBUTE } from "../../shared/timeline/look";
import type { Fps } from "../../shared/timeline/schema";
import { REGION_ATTRIBUTE } from "../../shared/timeline/regionStyle";
import { frameTime } from "../../shared/timeline/time";
import { KEYFRAMES_ATTRIBUTE } from "../timeline/keyframes";
import { readRegion, regionAttribute } from "../timeline/regions";

type Partner = NonNullable<Transcript["original"]["partners"]>[number];

interface Range {
  start: number;
  end: number;
}
const sourceTimeTolerance = 0.000001;
const round = (number: number) => Math.round(number * 1_000_000) / 1_000_000;

function playableSource({
  mediaStart,
  duration,
  playbackRate,
}: Transcript["original"]): Range {
  return { start: mediaStart, end: mediaStart + duration * playbackRate };
}

export function mediaElement(
  document: Document,
  elementId: string,
): Element | null {
  const selected = findTargetElement(document, { id: elementId });
  if (selected) return selected;
  const index = /^media:(\d+)$/.exec(elementId)?.[1];
  return index === undefined
    ? null
    : (document.querySelectorAll("video, audio").item(Number(index)) ?? null);
}

/** Marks the pieces of a clip linked to a transcript's clip; `data-cutroom-lane` names which clip. */
const PARTNER_ATTRIBUTE = "data-cutroom-partner";
const LANE_ATTRIBUTE = "data-cutroom-lane";

const mediaStartOf = (element: Element) =>
  Number(
    element.getAttribute("data-media-start") ??
      element.getAttribute("data-playback-start") ??
      "0",
  );

const marked = (document: Document, name: string, value: string) =>
  [...document.querySelectorAll(`[${name}]`)].filter(
    (element) => element.getAttribute(name) === value,
  );

/**
 * The clips linked to a transcript's clip, such as a video's sound. Script cuts them at the same
 * moments, so each must cover the same stretch of the timeline at the same rate.
 */
function linkedPartners(document: Document, media: Element): Element[] {
  const link = media.getAttribute("data-link");
  if (!link) return [];
  const timing = (element: Element) => [
    Number(element.getAttribute("data-start") ?? "0"),
    Number(element.getAttribute("data-duration")),
  ];
  const rate = (element: Element) =>
    Number(element.getAttribute("data-playback-rate") ?? "1");
  const own = timing(media);
  const partners = marked(document, "data-link", link).filter(
    (element) => element !== media,
  );
  for (const partner of partners) {
    if (!["VIDEO", "AUDIO"].includes(partner.tagName.toUpperCase()))
      throw new HttpError(
        422,
        "This clip is linked to a clip that is not video or audio. Unlink them to edit the script.",
      );
    if (
      timing(partner).some(
        (value, index) => !(Math.abs(value - own[index]!) <= 0.001),
      )
    )
      throw new HttpError(
        422,
        "This clip's linked picture or sound covers a different part of the timeline. Line them up, or unlink them, to edit the script.",
      );
    if (rate(partner) !== rate(media))
      throw new HttpError(
        422,
        "This clip's linked picture or sound plays at a different speed. Match their speeds, or unlink them, to edit the script.",
      );
  }
  return partners;
}

function requireEditableMedia(
  document: Document,
  elements: Element[],
  elementIds: string[],
) {
  if (elements.some(nestedTiming))
    throw new HttpError(
      422,
      "This media belongs to a nested timed scene. Ask the agent to edit its script with the surrounding scene.",
    );
  const linked = [...document.querySelectorAll("[data-link]")];
  if (
    elements.some((media) => {
      const link = media.getAttribute("data-link");
      return (
        link &&
        linked.some(
          (element) =>
            !elements.includes(element) &&
            element.getAttribute("data-link") === link,
        )
      );
    })
  )
    throw new HttpError(
      422,
      "This clip is linked to a clip that Script does not cut with it. Unlink that clip to edit the script.",
    );
  if (
    [...document.querySelectorAll("script")].some((script) =>
      elementIds.some((id) => id && script.textContent?.includes(`#${id}`)),
    )
  )
    throw new HttpError(
      422,
      "This media has scripted animation. Ask the agent to preserve its animation while cutting.",
    );
}

function nestedTiming(element: Element): boolean {
  const root = element.ownerDocument.querySelector("[data-composition-id]");
  let ancestor = element.parentElement;
  while (ancestor && ancestor !== element.ownerDocument.body) {
    if (ancestor !== root && ancestor.hasAttribute("data-start")) return true;
    ancestor = ancestor.parentElement;
  }
  return false;
}

export function transcriptStart(
  document: Document,
  transcript: Transcript,
): number {
  const group = [
    ...document.querySelectorAll("[data-cutroom-transcript]"),
  ].filter(
    (element) =>
      element.getAttribute("data-cutroom-transcript") === transcript.id,
  );
  let start: number;
  const anchor = [
    ...document.querySelectorAll("template[data-cutroom-anchor]"),
  ].find(
    (element) => element.getAttribute("data-cutroom-anchor") === transcript.id,
  );
  if (group.length)
    start = Math.min(
      ...group.map((element) => Number(element.getAttribute("data-start"))),
    );
  else if (anchor)
    start = Number(
      anchor.getAttribute("data-cutroom-start") ?? transcript.original.start,
    );
  else {
    const media = mediaElement(document, transcript.elementId);
    if (!media)
      throw new HttpError(
        409,
        "The transcript's media clip is no longer in this composition.",
      );
    start = Number(media.getAttribute("data-start") ?? 0);
  }
  if (!Number.isFinite(start) || start < 0)
    throw new HttpError(
      409,
      "The transcript's clip has invalid timeline timing. Correct it before editing the script.",
    );
  return start;
}

export function cutRanges(
  words: TranscriptWord[],
  cutWordIds: readonly string[],
): Range[] {
  const selected = new Set(cutWordIds);
  const ordered = [...words].sort((a, b) => a.start - b.start);
  const runs: Range[] = [];
  let previousSelected = false;
  for (const word of ordered) {
    if (!selected.has(word.id)) {
      previousSelected = false;
      continue;
    }
    const previous = runs.at(-1);
    if (previousSelected && previous)
      previous.end = Math.max(previous.end, word.end);
    else runs.push({ start: word.start, end: word.end });
    previousSelected = true;
  }
  const merged: Range[] = [];
  for (const range of runs) {
    const previous = merged.at(-1);
    if (previous && range.start <= previous.end + 0.001)
      previous.end = Math.max(previous.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
}

export function keptRanges(
  transcript: Transcript,
  cutWordIds: readonly string[] = transcript.cutWordIds,
): Range[] {
  const { start: sourceStart, end } = playableSource(transcript.original);
  let cursor = sourceStart;
  const kept: Range[] = [];
  for (const cut of cutRanges(transcript.words, cutWordIds)) {
    const start = Math.max(sourceStart, Math.min(end, cut.start));
    const cutEnd = Math.max(start, Math.min(end, cut.end));
    if (start > cursor + sourceTimeTolerance)
      kept.push({ start: cursor, end: start });
    cursor = Math.max(cursor, cutEnd);
  }
  if (cursor < end - sourceTimeTolerance) kept.push({ start: cursor, end });
  return kept;
}

/** Both inputs are ordered and disjoint. Keep only audio in the first set. */
function subtractRanges(ranges: Range[], kept: Range[]): Range[] {
  const removed: Range[] = [];
  let index = 0;
  for (const { start, end } of ranges) {
    let cursor = start;
    for (; index < kept.length; index++) {
      const range = kept[index]!;
      if (range.end <= cursor) continue;
      if (range.start >= end) break;
      if (range.start > cursor + sourceTimeTolerance)
        removed.push({ start: cursor, end: range.start });
      cursor = range.end;
      if (cursor >= end) break;
    }
    if (cursor < end - sourceTimeTolerance)
      removed.push({ start: cursor, end });
  }
  return removed;
}

function firstOverlappingWord(
  words: TranscriptWord[],
  ranges: Range[],
  includes: (id: string) => boolean,
): TranscriptWord | undefined {
  // Imported words are ordered by start, even when their ends overlap.
  let index = 0;
  for (const word of words) {
    if (!includes(word.id)) continue;
    while (
      index < ranges.length &&
      ranges[index]!.end <= word.start + sourceTimeTolerance
    )
      index++;
    const range = ranges[index];
    if (!range) return;
    if (word.end - Math.max(range.start, word.start) > sourceTimeTolerance)
      return word;
  }
}

export function transcriptView(transcript: Transcript, document?: Document) {
  const start = document
    ? transcriptStart(document, transcript)
    : transcript.original.start;
  const elements = document
    ? [...document.querySelectorAll("[data-cutroom-transcript]")].filter(
        (element) =>
          element.getAttribute("data-cutroom-transcript") === transcript.id,
      )
    : [];
  const anchor =
    document &&
    [...document.querySelectorAll("template[data-cutroom-anchor]")].some(
      (element) =>
        element.getAttribute("data-cutroom-anchor") === transcript.id,
    );
  if (document && !elements.length && !anchor) {
    const media = mediaElement(document, transcript.elementId);
    if (media) elements.push(media);
  }
  let cursor = transcript.original.start;
  const ranges = document
    ? elements
        .map((element) => {
          const timelineStart = Number(
            element.getAttribute("data-start") ?? "0",
          );
          const duration = Number(element.getAttribute("data-duration"));
          const mediaStart = Number(
            element.getAttribute("data-media-start") ??
              element.getAttribute("data-playback-start") ??
              "0",
          );
          const rate = Number(
            element.getAttribute("data-playback-rate") ?? "1",
          );
          if (
            ![timelineStart, duration, mediaStart, rate].every(
              Number.isFinite,
            ) ||
            timelineStart < 0 ||
            duration <= 0 ||
            mediaStart < 0 ||
            rate <= 0
          )
            throw new HttpError(
              409,
              "The transcript's clip has invalid media timing. Correct it before seeking its words.",
            );
          return {
            start: mediaStart,
            end: mediaStart + duration * rate,
            timelineStart,
            rate,
          };
        })
        .sort((a, b) => a.start - b.start)
    : keptRanges(transcript).map((range) => {
        const timelineStart = cursor;
        cursor += (range.end - range.start) / transcript.original.playbackRate;
        return {
          ...range,
          timelineStart,
          rate: transcript.original.playbackRate,
        };
      });
  const cutIds = new Set(transcript.cutWordIds);
  // Script cuts at the frame nearest each word's edge, so a kept word can start up to half a frame
  // before its piece.
  const fps = document
    ? parseFpsWithDefault(
        document
          .querySelector("[data-composition-id]")
          ?.getAttribute("data-fps") ?? undefined,
      )
    : null;
  const snap = fps?.ok ? (0.5 * fps.value.den) / fps.value.num : 0;
  let rangeIndex = 0;
  const words = transcript.words.map((word) => {
    while (rangeIndex < ranges.length && word.start >= ranges[rangeIndex]!.end)
      rangeIndex++;
    const range = ranges[rangeIndex];
    if (
      !range ||
      word.start < range.start - 0.001 - snap * range.rate ||
      word.start >= range.end
    )
      return {
        ...word,
        cut: cutIds.has(word.id),
        timelineStart: null,
        timelineEnd: null,
      };
    const at = (time: number) =>
      round(
        range.timelineStart +
          (Math.max(time, range.start) - range.start) / range.rate,
      );
    return {
      ...word,
      cut: cutIds.has(word.id),
      timelineStart: at(word.start),
      // A word cut short by the end of its piece ends there.
      timelineEnd: at(Math.min(word.end, range.end)),
    };
  });
  return {
    ...transcript,
    original: { ...transcript.original, start },
    words,
    duration: round(
      ranges.reduce(
        (sum, range) => sum + (range.end - range.start) / range.rate,
        0,
      ),
    ),
  };
}

export function originalClip(source: string, elementId: string) {
  const { document } = parseSourceDocument(source);
  const media = mediaElement(document, elementId);
  if (!media || !["VIDEO", "AUDIO"].includes(media.tagName.toUpperCase()))
    throw new HttpError(
      422,
      "Choose the video or audio element to edit its script.",
    );
  const partners = linkedPartners(document, media);
  requireEditableMedia(
    document,
    [media, ...partners],
    [elementId, media.id, ...partners.map((partner) => partner.id)],
  );
  const start = Number(media.getAttribute("data-start") ?? "0");
  const duration = Number(media.getAttribute("data-duration"));
  const mediaStart = Number(
    media.getAttribute("data-media-start") ??
      media.getAttribute("data-playback-start") ??
      "0",
  );
  const playbackRate = Number(media.getAttribute("data-playback-rate") ?? "1");
  if (
    ![start, duration, mediaStart, playbackRate].every(Number.isFinite) ||
    start < 0 ||
    duration <= 0 ||
    mediaStart < 0 ||
    playbackRate <= 0
  ) {
    throw new HttpError(
      422,
      "Script editing needs a media clip with numeric start, duration, and playback rate.",
    );
  }
  return { html: media.outerHTML, start, duration, mediaStart, playbackRate };
}

/** A kept stretch of the transcript's clip, in seconds after its first source frame, on the timeline. */
interface Span {
  /** The frame the stretch starts on, which names its piece across cuts. */
  frame: number;
  from: number;
  to: number;
}

/**
 * The stretches `cutWordIds` keeps. Snapped, every edge inside the clip is the nearest whole frame,
 * taken once from the exact word times; unsnapped, the edges are the exact word times, where Script
 * wrote pieces before it snapped to frames.
 */
function keptSpans(
  transcript: Transcript,
  cutWordIds: readonly string[],
  fps: Fps,
  snap: boolean,
): Span[] {
  const { mediaStart, duration, playbackRate } = transcript.original;
  const sourceEnd = playableSource(transcript.original).end;
  const frames = (seconds: number) => (seconds * fps.num) / fps.den;
  const offset = (time: number) => {
    if (time === sourceEnd) return duration;
    const exact = (time - mediaStart) / playbackRate;
    return snap
      ? Math.min(duration, frameTime(Math.round(frames(exact)), fps))
      : exact;
  };
  const spans: Span[] = [];
  for (const range of keptRanges(transcript, cutWordIds)) {
    const from = offset(range.start);
    const to = offset(range.end);
    if (to <= from) continue;
    const previous = spans.at(-1);
    // A cut shorter than half a frame snaps away, joining the stretches around it.
    if (previous && from <= previous.to) previous.to = to;
    else spans.push({ frame: Math.round(frames(from)), from, to });
  }
  return spans;
}

/**
 * The partners a later cut takes: each clip linked to the transcript's clip at its first cut, while
 * its pieces stay linked to the clip's pieces. One the owner unlinked is released: Script leaves its
 * pieces as they are and stops marking them as its own.
 */
function currentPartners(
  document: Document,
  transcript: Transcript,
  group: Element[],
) {
  const links = new Set(
    group.flatMap((element) => element.getAttribute("data-link") ?? []),
  );
  const marks = marked(document, PARTNER_ATTRIBUTE, transcript.id);
  return (transcript.original.partners ?? []).flatMap((partner) => {
    const pieces = marks.filter(
      (element) => element.getAttribute(LANE_ATTRIBUTE) === partner.elementId,
    );
    if (!group.length && !pieces.length) return [{ ...partner, pieces }];
    const linked = pieces.filter((element) =>
      links.has(element.getAttribute("data-link") ?? ""),
    );
    if (linked.length && linked.length === pieces.length)
      return [{ ...partner, pieces }];
    if (linked.length)
      throw new HttpError(
        422,
        "Only some of this clip's picture and sound are still linked. Link them all again, or unlink them all, to edit the script.",
      );
    for (const element of pieces) {
      element.removeAttribute(PARTNER_ATTRIBUTE);
      element.removeAttribute(LANE_ATTRIBUTE);
    }
    return [];
  });
}

/**
 * Script cuts rebuild the transcript's media lane, and the lane of each clip still linked to it, in
 * one pass over the document. Piece edges are whole frames, so picture and sound are cut at the same
 * frames whatever their in-points, and every lane ripples by the same amount. A piece whose first
 * frame the cut keeps keeps its element and id. Other tracks keep their authored timing.
 */
export function applyTranscriptCuts(
  source: string,
  transcript: Transcript,
  cutWordIds: string[],
  action: CutWords["action"],
  /** Names a new piece from a base such as `talk-cut`; the piece ids keep `-cut-`. */
  newId: (base: string) => string,
  /** The name of each locked track, such as A1, by index. */
  lockedTracks: ReadonlyMap<number, string> = new Map(),
): {
  html: string;
  partners: Partner[];
  /** Clips the cut only moved, which review leaves unmarked, as it does a ripple's. */
  shifted: string[];
  /** The timeline frames where footage left, which review marks. */
  frames: number[];
} {
  const { document } = parseSourceDocument(source);
  const root = document.querySelector("[data-composition-id]");
  const parsedFps = parseFpsWithDefault(
    root?.getAttribute("data-fps") ?? undefined,
  );
  if (!parsedFps.ok)
    throw new HttpError(
      422,
      "Script editing needs a composition with a valid frame rate.",
    );
  const fps = parsedFps.value;
  const group = marked(document, "data-cutroom-transcript", transcript.id);
  let anchor = marked(document, "data-cutroom-anchor", transcript.id).find(
    (element) => element.tagName.toUpperCase() === "TEMPLATE",
  );
  const originalElement = anchor
    ? findTargetElement(document, { id: transcript.elementId })
    : mediaElement(document, transcript.elementId);
  if (group.length === 0 && !anchor && originalElement)
    group.push(originalElement);
  // The first cut takes the clip's linked partners; later cuts take those still linked.
  const partners = anchor
    ? currentPartners(document, transcript, group)
    : (originalElement ? linkedPartners(document, originalElement) : []).map(
        (element) => {
          if (!element.id)
            element.setAttribute("id", newId(`${transcript.elementId}-linked`));
          return {
            elementId: element.id,
            html: element.outerHTML,
            pieces: [element],
          };
        },
      );
  const partnerPieces = partners.flatMap((partner) => partner.pieces);
  requireEditableMedia(
    document,
    [...(group.length ? group : anchor ? [anchor] : []), ...partnerPieces],
    [
      transcript.elementId,
      ...[...group, ...partnerPieces].map((element) => element.id),
    ],
  );
  const fingerprint = (element: Element) => {
    const clone = element.cloneNode(true);
    if (clone.nodeType !== 1) return "";
    const container = document.createElement("div");
    container.appendChild(clone);
    for (const node of container.querySelectorAll("*")) {
      for (const name of [
        "id",
        "data-hf-id",
        "data-start",
        "data-duration",
        "data-end",
        "data-media-start",
        "data-playback-start",
        "data-cutroom-transcript",
        PARTNER_ATTRIBUTE,
        LANE_ATTRIBUTE,
        "data-link",
        // The clip's fades sit on its first and last pieces, as a razor leaves them.
        "data-fade-in",
        "data-fade-out",
      ])
        node.removeAttribute(name);
    }
    return container.innerHTML;
  };
  if (!anchor) {
    if (!originalElement?.parentNode)
      throw new HttpError(
        409,
        "The media clip moved or was removed. Reimport its transcript before cutting.",
      );
    anchor = document.createElement("template");
    anchor.setAttribute("data-cutroom-anchor", transcript.id);
    originalElement.parentNode.insertBefore(anchor, originalElement);
  }
  const firstMedia = (html: string) =>
    parseSourceDocument(html).document.querySelector("video, audio");
  const mediaSource = (element: Element | null) =>
    element?.getAttribute("src") ??
    element?.querySelector("source")?.getAttribute("src");
  const rate = (element: Element | null) =>
    Number(element?.getAttribute("data-playback-rate") ?? "1");
  // Each lane is rebuilt from a current piece, or from its original once every word is cut.
  const lanes = [
    {
      id: transcript.elementId,
      pieces: group,
      original: firstMedia(transcript.original.html),
      mediaStart: transcript.original.mediaStart,
    },
    ...partners.map((partner) => {
      const original = firstMedia(partner.html);
      return {
        id: partner.elementId,
        pieces: partner.pieces,
        original,
        mediaStart: original ? mediaStartOf(original) : 0,
      };
    }),
  ];
  if (
    lanes.some(({ pieces, original }) => {
      const media = pieces[0] ?? original;
      return (
        mediaSource(media) !== mediaSource(original) ||
        rate(media) !== transcript.original.playbackRate
      );
    })
  ) {
    throw new HttpError(
      409,
      "The clip's source or playback rate changed. Revert that edit before changing its script cuts.",
    );
  }
  const trackOf = (element: Element | null | undefined) =>
    element?.getAttribute("data-track-index") ?? null;
  const track =
    trackOf(group[0]) ??
    anchor.getAttribute("data-cutroom-track") ??
    trackOf(lanes[0]!.original) ??
    "0";
  const tracks = new Set([
    track,
    ...lanes
      .slice(1)
      .map(({ pieces, original }) => trackOf(pieces[0] ?? original) ?? "0"),
  ]);
  for (const index of tracks) {
    const locked = lockedTracks.get(Number(index));
    if (locked !== undefined)
      throw new HttpError(
        422,
        `Track ${locked} is locked. Unlock it to edit the script.`,
      );
  }
  const currentStart = group.length
    ? Math.min(
        ...group.map((element) =>
          Number(
            element.getAttribute("data-start") ?? transcript.original.start,
          ),
        ),
      )
    : Number(
        anchor.getAttribute("data-cutroom-start") ?? transcript.original.start,
      );
  const ordered = lanes.map(({ pieces }) =>
    [...pieces].sort((a, b) => mediaStartOf(a) - mediaStartOf(b)),
  );
  const frameOf = (seconds: number) =>
    Math.round((seconds * fps.num) / fps.den);
  /**
   * Each piece as a stretch of the clip, when every lane's pieces lie end to end on `spans`. A
   * kept stretch may be in several pieces: one a razor split, or one Script kept apart because its
   * pieces' settings differ. Every lane must be split at the same frames.
   */
  const piecesOn = (spans: Span[], tolerance: number) => {
    let shared: Span[] | undefined;
    // A linked partner may start its source later than the transcript's clip, as a separate recording can.
    for (const [index, { mediaStart }] of lanes.entries()) {
      const pieces = ordered[index]!;
      const found: Span[] = [];
      let at = currentStart;
      for (const span of spans) {
        let from = span.from;
        while (from < span.to - tolerance) {
          const element = pieces[found.length];
          if (!element) return;
          const duration = Number(element.getAttribute("data-duration"));
          if (
            !(duration > 0) ||
            Math.abs(Number(element.getAttribute("data-start") ?? "0") - at) >
              tolerance ||
            Math.abs(
              mediaStartOf(element) -
                (mediaStart + from * transcript.original.playbackRate),
            ) > tolerance
          )
            return;
          // An edge inside a kept stretch sits on a frame, where a razor or an earlier cut put it.
          const end = from + duration;
          const to =
            Math.abs(end - span.to) <= tolerance
              ? span.to
              : Math.abs(end - frameTime(frameOf(end), fps)) <= tolerance
                ? frameTime(frameOf(end), fps)
                : end;
          if (to > span.to + tolerance) return;
          found.push({ frame: frameOf(from), from, to });
          at += to - from;
          from = to;
        }
      }
      if (found.length !== pieces.length) return;
      if (
        shared?.some(
          (piece, at) => Math.abs(piece.from - found[at]!.from) > tolerance,
        ) ||
        (shared && shared.length !== found.length)
      )
        return;
      shared ??= found;
    }
    return shared;
  };
  // Pieces Script wrote before it snapped to frames sit at the exact word times; this cut snaps them.
  const prior = (
    [
      [keptSpans(transcript, transcript.cutWordIds, fps, true), 0.0001],
      [keptSpans(transcript, transcript.cutWordIds, fps, false), 0.001],
    ] as const
  )
    .map(([spans, tolerance]) => piecesOn(spans, tolerance))
    .find((pieces) => pieces !== undefined);
  if (!prior)
    throw new HttpError(
      409,
      "This clip's timing changed outside Script. Undo that timing edit before changing its script cuts.",
    );
  const sourceRange = playableSource(transcript.original);
  const kept = keptRanges(transcript, cutWordIds);
  const selected = new Set(cutWordIds);
  if (action === "cut") {
    // Previously cut audio can overlap a kept word in older projects.
    const conflict = firstOverlappingWord(
      transcript.words,
      subtractRanges(keptRanges(transcript), kept),
      (id) => !selected.has(id),
    );
    if (conflict)
      throw new HttpError(
        422,
        `Cut would remove audio from the kept word "${conflict.text}". Select the overlapping words together.`,
      );
  } else if (selected.size) {
    const previous = new Set(transcript.cutWordIds);
    const conflict = firstOverlappingWord(
      transcript.words,
      subtractRanges([sourceRange], kept),
      (id) => previous.has(id) && !selected.has(id),
    );
    if (conflict)
      throw new HttpError(
        422,
        `Restoring "${conflict.text}" would leave some of its audio cut. Restore the overlapping words together.`,
      );
  }
  anchor.setAttribute("data-cutroom-start", String(currentStart));
  anchor.setAttribute("data-cutroom-track", track);
  // Each new piece takes the settings of the piece its first frame was in, or of the piece before
  // the gap a restored word fills. Where two pieces in a row differ, their edge stays a cut.
  const settingsAt = (from: number) =>
    Math.max(
      0,
      prior.findLastIndex((piece) => piece.from <= from + sourceTimeTolerance),
    );
  const edges = prior
    .slice(1)
    .filter((_, piece) =>
      ordered.some(
        (pieces) =>
          fingerprint(pieces[piece]!) !== fingerprint(pieces[piece + 1]!),
      ),
    )
    .map(({ from }) => from);
  const next = keptSpans(transcript, cutWordIds, fps, true).flatMap((span) => {
    const inside = edges.filter(
      (edge) =>
        edge > span.from + sourceTimeTolerance &&
        edge < span.to - sourceTimeTolerance,
    );
    return [span.from, ...inside].map((from, piece) => ({
      frame: frameOf(from),
      from,
      to: inside[piece] ?? span.to,
    }));
  });
  let cursor = currentStart;
  const starts = next.map(({ from, to }) => {
    const start = cursor;
    cursor += to - from;
    return start;
  });
  const oldDuration = group.reduce(
    (sum, element) => sum + Number(element.getAttribute("data-duration") ?? 0),
    0,
  );
  const delta = cursor - currentStart - oldDuration;
  const oldEnd = currentStart + oldDuration;
  // The look spans whatever the clips span, so it never counts toward the end; it is fitted below.
  const maxEnd = () =>
    Math.max(
      0,
      ...[...document.querySelectorAll("[data-start][data-duration]")]
        .filter((element) => !element.hasAttribute("data-composition-id"))
        .filter((element) => !element.hasAttribute(LOOK_ATTRIBUTE))
        .filter((element) => !nestedTiming(element))
        .map(
          (element) =>
            Number(element.getAttribute("data-start")) +
            Number(element.getAttribute("data-duration")),
        )
        .filter(Number.isFinite),
    );
  const beforeMax = maxEnd();
  const rootDuration = Number(root?.getAttribute("data-duration") ?? "0");
  const tail =
    oldDuration === 0 && beforeMax === 0 && rootDuration === 0.001
      ? 0
      : Math.max(0, rootDuration - beforeMax);
  const lanePieces = new Set(lanes.flatMap(({ pieces }) => pieces));
  const shifted: string[] = [];
  for (const element of document.querySelectorAll(
    "[data-start][data-duration]",
  )) {
    if (
      lanePieces.has(element) ||
      !tracks.has(element.getAttribute("data-track-index") ?? "0") ||
      nestedTiming(element) ||
      element.hasAttribute("data-composition-id")
    )
      continue;
    const start = Number(element.getAttribute("data-start"));
    if (Number.isFinite(start) && start >= oldEnd - 0.000001 && delta) {
      element.setAttribute(
        "data-start",
        String(canonicalSeconds(start + delta)),
      );
      if (element.id) shifted.push(element.id);
    }
  }
  const styles = [...document.querySelectorAll("style")].map(
    (style) => style.textContent ?? "",
  );
  const reused = new Set<Element>();
  const timing = (element: Element) =>
    ["data-duration", "data-media-start"].map((name) =>
      element.getAttribute(name),
    );
  let previous: Node = anchor;
  const rebuilt = lanes.map((lane, index) => {
    const byFrame = new Map(
      ordered[index]!.map((element, piece) => [prior[piece]!.frame, element]),
    );
    // The main lane sits after its anchor; a partner lane where its first piece was.
    const marker = document.createComment("");
    const place = index ? lane.pieces[0] : undefined;
    const parent = place?.parentNode ?? previous.parentNode!;
    parent.insertBefore(marker, place ?? previous.nextSibling);
    const styled = (id: string) => styles.some((css) => css.includes(`#${id}`));
    // Settings are read as the pieces were before this cut, which reuses and changes some of them.
    const snapshot = ordered[index]!.map(
      (element) => element.cloneNode(true) as Element,
    );
    const elements = next.map((span, piece) => {
      const settings = prior.length ? settingsAt(span.from) : null;
      const template = settings === null ? lane.original : snapshot[settings]!;
      if (!template)
        throw new HttpError(409, "The original media clip cannot be restored.");
      // Where a cut moved a piece's first frame, a razor's right piece is what it becomes.
      const moved =
        settings !== null &&
        Math.abs(span.from - prior[settings]!.from) > sourceTimeTolerance;
      const shortened =
        settings !== null &&
        span.to < prior[settings]!.to - sourceTimeTolerance;
      if (
        moved &&
        (template.hasAttribute("data-automation") ||
          template.hasAttribute(KEYFRAMES_ATTRIBUTE))
      )
        throw new HttpError(
          409,
          "A piece of this clip has keyframes or automation, and this cut would move its first frame. Remove them, or make this cut on the timeline.",
        );
      let element = byFrame.get(span.frame);
      const before = element && [
        element.getAttribute("data-start"),
        ...timing(element),
      ];
      if (element) {
        byFrame.delete(span.frame);
        reused.add(element);
      } else {
        element = document.importNode(template, true);
        for (const node of [element, ...element.querySelectorAll("*")])
          node.removeAttribute("data-hf-id");
        // A transition belongs to the edit it plays across, not to a join inside the speech.
        if (moved)
          for (const name of element.getAttributeNames())
            if (name.startsWith("data-transition-in"))
              element.removeAttribute(name);
        // A clip restored to its first frame takes back its own id when no piece has it.
        const id =
          span.frame === 0 && !findTargetElement(document, { id: lane.id })
            ? lane.id
            : newId(`${lane.id}-cut`);
        element.setAttribute("id", id);
        if (template.id && template.id !== id && styled(template.id))
          duplicateCssRulesForId(document, template.id, id);
        if (!partners.length) element.removeAttribute("data-link");
      }
      if (index) {
        element.removeAttribute("data-cutroom-transcript");
        element.setAttribute(PARTNER_ATTRIBUTE, transcript.id);
        element.setAttribute(LANE_ATTRIBUTE, lane.id);
      } else element.setAttribute("data-cutroom-transcript", transcript.id);
      element.setAttribute(
        "data-start",
        String(canonicalSeconds(starts[piece]!)),
      );
      element.setAttribute(
        "data-duration",
        String(canonicalSeconds(span.to - span.from)),
      );
      element.setAttribute(
        "data-media-start",
        String(
          canonicalSeconds(
            lane.mediaStart + span.from * transcript.original.playbackRate,
          ),
        ),
      );
      element.removeAttribute("data-playback-start");
      element.removeAttribute("data-end");
      // A zoom ramps in on a piece's own first frame and out on its last, as a razor leaves it.
      const region = readRegion(
        element.getAttribute(REGION_ATTRIBUTE) ?? undefined,
        fps,
      );
      if (region && (moved || shortened))
        element.setAttribute(
          REGION_ATTRIBUTE,
          regionAttribute(
            {
              ...region,
              ...(moved && { in: 0 }),
              ...(shortened && { out: 0 }),
            },
            fps,
          ),
        );
      if (
        before &&
        before[0] !== element.getAttribute("data-start") &&
        timing(element).every((value, field) => value === before[field + 1])
      )
        shifted.push(element.id);
      parent.insertBefore(element, marker);
      return element;
    });
    // Fade in on the first piece and out on the last, as a razor leaves them: a fade on a join
    // the script cut made would dip the speech mid-sentence.
    const fadeIn = (ordered[index]![0] ?? lane.original)?.getAttribute(
      "data-fade-in",
    );
    const fadeOut = (ordered[index]!.at(-1) ?? lane.original)?.getAttribute(
      "data-fade-out",
    );
    for (const element of elements) {
      element.removeAttribute("data-fade-in");
      element.removeAttribute("data-fade-out");
    }
    if (fadeIn) elements[0]?.setAttribute("data-fade-in", fadeIn);
    if (fadeOut) elements.at(-1)?.setAttribute("data-fade-out", fadeOut);
    for (const element of byFrame.values()) {
      if (element.id && element.id !== lane.id && styled(element.id))
        dropCssRulesForId(document, element.id);
      element.remove();
    }
    previous = elements.at(-1) ?? marker.previousSibling ?? previous;
    marker.remove();
    return elements;
  });
  // Each kept stretch links its own picture and sound, as a razor across a linked pair does.
  if (partners.length) {
    const taken = new Set(
      [...document.querySelectorAll("[data-link]")].map((element) =>
        element.getAttribute("data-link"),
      ),
    );
    let count = 0;
    const fresh = () => {
      while (taken.has(`lk-${++count}`));
      return `lk-${count}`;
    };
    // The first piece keeps the clip's own link; a later piece the cut keeps keeps its link.
    const named = new Set<string>();
    const original = lanes[0]!.original?.getAttribute("data-link");
    rebuilt[0]!.forEach((element, piece) => {
      const own = reused.has(element)
        ? element.getAttribute("data-link")
        : null;
      const link =
        piece === 0 && original
          ? original
          : own && own !== original && !named.has(own)
            ? own
            : fresh();
      named.add(link);
      for (const elements of rebuilt)
        elements[piece]!.setAttribute("data-link", link);
    });
  }
  if (root && Number.isFinite(rootDuration)) {
    const duration = String(Math.max(0.001, canonicalSeconds(maxEnd() + tail)));
    root.setAttribute("data-duration", duration);
    document
      .querySelector(`[${LOOK_ATTRIBUTE}]`)
      ?.setAttribute("data-duration", duration);
  }
  // Where footage left: each join between kept stretches, or edge of the clip, that the cut made.
  const joins = (spans: Span[]) =>
    [...spans, null].map((span, index) => {
      const before = spans[index - 1];
      return `${before ? Math.round(before.to * 1e6) : "start"}:${span ? Math.round(span.from * 1e6) : "end"}`;
    });
  const priorJoins = new Set(joins(prior));
  const frames = joins(next).flatMap((join, index) =>
    priorJoins.has(join)
      ? []
      : [Math.round(((starts[index] ?? cursor) * fps.num) / fps.den)],
  );
  return {
    // New pieces get their stable ids now, so the preview never writes different bytes later.
    html: ensureHfIds(document.toString()),
    partners: partners.map(({ elementId, html }) => ({ elementId, html })),
    shifted,
    frames,
  };
}
