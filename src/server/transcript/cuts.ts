import {
  findTargetElement,
  parseSourceDocument,
  splitElementInHtml,
} from "@hyperframes/studio-server";
import type {
  CutWords,
  Transcript,
  TranscriptWord,
} from "../../shared/project";

type Partner = NonNullable<Transcript["original"]["partners"]>[number];
import { HttpError } from "../../shared/errors";
import { LOOK_ATTRIBUTE } from "../../shared/timeline/look";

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
    Number(element.getAttribute("data-playback-rate") ?? "1"),
  ];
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
  cutWordIds = transcript.cutWordIds,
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
  let rangeIndex = 0;
  const words = transcript.words.map((word) => {
    while (rangeIndex < ranges.length && word.start >= ranges[rangeIndex]!.end)
      rangeIndex++;
    const range = ranges[rangeIndex];
    if (!range || word.start < range.start - 0.001 || word.start >= range.end)
      return {
        ...word,
        cut: cutIds.has(word.id),
        timelineStart: null,
        timelineEnd: null,
      };
    const at = (time: number) =>
      round(range.timelineStart + (time - range.start) / range.rate);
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

/**
 * Script cuts ripple the transcript's media lane, and the lane of each clip linked to it, by the
 * same amount, so picture and sound stay together. Other tracks retain their authored timing.
 */
export function applyTranscriptCuts(
  source: string,
  transcript: Transcript,
  cutWordIds: string[],
  action: CutWords["action"],
  /** Names a new piece from a base such as `talk-cut`; the piece ids keep `-cut-`. */
  newId: (base: string) => string,
): { html: string; partners: Partner[] } {
  const { document } = parseSourceDocument(source);
  const group = marked(document, "data-cutroom-transcript", transcript.id);
  let anchor = marked(document, "data-cutroom-anchor", transcript.id).find(
    (element) => element.tagName.toUpperCase() === "TEMPLATE",
  );
  const originalElement = anchor
    ? findTargetElement(document, { id: transcript.elementId })
    : mediaElement(document, transcript.elementId);
  if (group.length === 0 && !anchor && originalElement)
    group.push(originalElement);
  // The first cut takes the clip's linked partners; later cuts find their pieces by mark.
  const partners = anchor
    ? (transcript.original.partners ?? []).map((partner) => ({
        ...partner,
        pieces: marked(document, PARTNER_ATTRIBUTE, transcript.id).filter(
          (element) =>
            element.getAttribute(LANE_ATTRIBUTE) === partner.elementId,
        ),
      }))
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
        "data-link",
      ])
        node.removeAttribute(name);
    }
    return container.innerHTML;
  };
  if (
    [group, ...partners.map((partner) => partner.pieces)].some((pieces) =>
      pieces.some(
        (element) => fingerprint(element) !== fingerprint(pieces[0]!),
      ),
    )
  )
    throw new HttpError(
      409,
      "A split segment has independent edits. Ask the agent to preserve those edits while changing the script.",
    );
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
      template: group[0]?.outerHTML ?? transcript.original.html,
      original: firstMedia(transcript.original.html),
      mediaStart: transcript.original.mediaStart,
    },
    ...partners.map((partner) => {
      const original = firstMedia(partner.html);
      return {
        id: partner.elementId,
        pieces: partner.pieces,
        template: partner.pieces[0]?.outerHTML ?? partner.html,
        original,
        mediaStart: original ? mediaStartOf(original) : 0,
      };
    }),
  ];
  if (
    lanes.some(({ template, original }) => {
      const media = firstMedia(template);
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
  const oldDuration = group.reduce(
    (sum, element) => sum + Number(element.getAttribute("data-duration") ?? 0),
    0,
  );
  const priorRanges = keptRanges(transcript);
  // A linked partner may start its source later than the transcript's clip, as a separate recording can.
  const timingMatches = lanes.every(({ pieces, mediaStart }) => {
    const offset = mediaStart - transcript.original.mediaStart;
    const ordered = [...pieces].sort(
      (a, b) => mediaStartOf(a) - mediaStartOf(b),
    );
    let expectedStart = currentStart;
    return (
      ordered.length === priorRanges.length &&
      ordered.every((element, index) => {
        const range = priorRanges[index]!;
        const start = Number(element.getAttribute("data-start") ?? "0");
        const duration = Number(element.getAttribute("data-duration"));
        const pieceMediaStart = mediaStartOf(element);
        const expectedDuration =
          (range.end - range.start) / transcript.original.playbackRate;
        const matches =
          [start, duration, pieceMediaStart].every(Number.isFinite) &&
          Math.abs(start - expectedStart) <= 0.001 &&
          Math.abs(duration - expectedDuration) <= 0.001 &&
          Math.abs(pieceMediaStart - offset - range.start) <= 0.001;
        expectedStart += expectedDuration;
        return matches;
      })
    );
  });
  if (!timingMatches)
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
      subtractRanges(priorRanges, kept),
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
  const trackOf = (html: string) =>
    firstMedia(html)?.getAttribute("data-track-index") ?? null;
  const track =
    group[0]?.getAttribute("data-track-index") ??
    anchor.getAttribute("data-cutroom-track") ??
    trackOf(transcript.original.html) ??
    "0";
  const tracks = new Set([
    track,
    ...lanes.slice(1).map(({ template }) => trackOf(template) ?? "0"),
  ]);
  anchor.setAttribute("data-cutroom-start", String(currentStart));
  anchor.setAttribute("data-cutroom-track", track);
  const newDuration = kept.reduce(
    (sum, range) =>
      sum + (range.end - range.start) / transcript.original.playbackRate,
    0,
  );
  const delta = round(newDuration - oldDuration);
  const oldEnd = round(currentStart + oldDuration);
  // The look spans whatever the clips span, so it never counts toward the end; it is fitted below.
  const maxEnd = (doc: Document) =>
    Math.max(
      0,
      ...[...doc.querySelectorAll("[data-start][data-duration]")]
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
  const beforeMax = maxEnd(document);
  const rootDuration = Number(
    document
      .querySelector("[data-composition-id]")
      ?.getAttribute("data-duration") ?? "0",
  );
  const tail =
    oldDuration === 0 && beforeMax === 0 && rootDuration === 0.001
      ? 0
      : Math.max(0, rootDuration - beforeMax);
  const lanePieces = new Set(lanes.flatMap(({ pieces }) => pieces));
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
    if (Number.isFinite(start) && start >= oldEnd - 0.000001)
      element.setAttribute("data-start", String(round(start + delta)));
  }
  // Each lane goes back to one whole clip where its first piece was, then splits at the kept words.
  let previous: Node = anchor;
  for (const [index, lane] of lanes.entries()) {
    const media = firstMedia(lane.template);
    const place = index ? (lane.pieces[0] ?? null) : anchor.nextSibling;
    const parent = index
      ? (place?.parentNode ?? previous.parentNode)
      : anchor.parentNode;
    if (!media || !parent)
      throw new HttpError(409, "The original media clip cannot be restored.");
    const imported = document.importNode(media, true);
    imported.setAttribute("id", lane.id);
    if (index) {
      imported.removeAttribute("data-cutroom-transcript");
      imported.setAttribute(PARTNER_ATTRIBUTE, transcript.id);
      imported.setAttribute(LANE_ATTRIBUTE, lane.id);
    } else imported.setAttribute("data-cutroom-transcript", transcript.id);
    imported.setAttribute("data-start", String(currentStart));
    imported.setAttribute(
      "data-duration",
      String(transcript.original.duration),
    );
    imported.setAttribute("data-media-start", String(lane.mediaStart));
    imported.removeAttribute("data-playback-start");
    parent.insertBefore(imported, place ?? previous.nextSibling);
    for (const element of lane.pieces) element.remove();
    previous = imported;
  }
  let html = `${source.trimStart().toLowerCase().startsWith("<!doctype") ? "<!doctype html>\n" : ""}${document.documentElement.outerHTML}`;
  const boundaries = [
    ...new Set(kept.flatMap((range) => [range.start, range.end])),
  ]
    .filter(
      (time) =>
        time > sourceRange.start + 0.001 && time < sourceRange.end - 0.001,
    )
    .sort((a, b) => a - b);
  for (const lane of lanes) {
    let rightId = lane.id;
    for (const boundary of boundaries) {
      const time =
        currentStart +
        (boundary - transcript.original.mediaStart) /
          transcript.original.playbackRate;
      const split = splitElementInHtml(
        html,
        { id: rightId },
        time,
        newId(`${lane.id}-cut`),
      );
      if (!split.matched || !split.newId)
        throw new HttpError(
          422,
          "Could not split this media clip at a word boundary.",
        );
      html = split.html;
      rightId = split.newId;
    }
  }
  const finalDocument = parseSourceDocument(html).document;
  const keptPieces = lanes.map((lane, index) => {
    const offset = lane.mediaStart - transcript.original.mediaStart;
    const pieces = (
      index
        ? marked(finalDocument, PARTNER_ATTRIBUTE, transcript.id).filter(
            (element) => element.getAttribute(LANE_ATTRIBUTE) === lane.id,
          )
        : marked(finalDocument, "data-cutroom-transcript", transcript.id)
    ).sort((a, b) => mediaStartOf(a) - mediaStartOf(b));
    let cursor = currentStart;
    let keptIndex = 0;
    return pieces.filter((piece) => {
      const mediaStart = mediaStartOf(piece) - offset;
      const duration = Number(piece.getAttribute("data-duration"));
      const end = mediaStart + duration * transcript.original.playbackRate;
      while (
        keptIndex < kept.length &&
        mediaStart >= kept[keptIndex]!.end - 0.001
      )
        keptIndex++;
      const range = kept[keptIndex];
      if (
        !range ||
        mediaStart < range.start - 0.001 ||
        end > range.end + 0.001
      ) {
        piece.remove();
        return false;
      }
      piece.setAttribute("data-start", String(round(cursor)));
      piece.setAttribute("data-duration", String(round(duration)));
      cursor += duration;
      return true;
    });
  });
  // Each kept stretch links its own picture and sound, as a razor across a linked pair does.
  if (partners.length) {
    const link = firstMedia(lanes[0]!.template)?.getAttribute("data-link");
    const taken = new Set(
      [...finalDocument.querySelectorAll("[data-link]")]
        .filter(
          (element) => !keptPieces.some((pieces) => pieces.includes(element)),
        )
        .map((element) => element.getAttribute("data-link")),
    );
    if (link) taken.add(link);
    let count = 0;
    const fresh = () => {
      while (taken.has(`lk-${++count}`));
      return `lk-${count}`;
    };
    keptPieces[0]!.forEach((_, index) => {
      const name = index === 0 && link ? link : fresh();
      for (const pieces of keptPieces)
        pieces[index]?.setAttribute("data-link", name);
    });
  }
  const root = finalDocument.querySelector("[data-composition-id]");
  if (root && Number.isFinite(rootDuration)) {
    const duration = String(
      Math.max(0.001, round(maxEnd(finalDocument) + tail)),
    );
    root.setAttribute("data-duration", duration);
    finalDocument
      .querySelector(`[${LOOK_ATTRIBUTE}]`)
      ?.setAttribute("data-duration", duration);
  }
  return {
    html: finalDocument.toString(),
    partners: partners.map(({ elementId, html }) => ({ elementId, html })),
  };
}
