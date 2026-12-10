import { posix } from "node:path";
import { parseFpsWithDefault } from "@hyperframes/core";
import { parseSourceDocument } from "@hyperframes/studio-server";
import type { FileMutationInput } from "@hyperframes/studio-server";
import { HttpError } from "../../shared/errors";
import { captionText } from "../../shared/captions";
import type {
  CaptionStyle,
  Captions,
  CaptionsView,
} from "../../shared/captions";
import type { Project, Transcript, TranscriptView } from "../../shared/project";
import { localMediaPath } from "../../shared/media";
import {
  canonicalSeconds,
  durationAfter,
  toFrames,
  toSeconds,
} from "../../shared/timeline/apply";
import type {
  Fps,
  Timeline,
  TimelineSettings,
} from "../../shared/timeline/schema";
import { readSource } from "../projects/store";
import type { ProjectStore } from "../projects/store";
import { projectWritePath } from "../projects/path";
import {
  patchComposition,
  setElementAttributes,
} from "../timeline/composition";
import type { ParsedComposition } from "../timeline/composition";
import { transcriptView } from "../transcript/cuts";
import { readTimeline } from "../timeline/read";
import { groupWords, readCaptions, renderCaptions } from "./captions";
import type { CaptionsFrame } from "./captions";

/** The track kind HyperFrames Studio and lint read on a captions host. */
export const CAPTIONS_TRACK_KIND = "captions";

/** Less of a word than this on the timeline is not heard, so it is not captioned. */
const SLIVER = 0.05;

/** A captions clip in a composition and the file it plays. */
export interface PlacedCaptions {
  clipId: string;
  /** Seconds, as the host writes them. */
  start: number;
  duration: number;
  /** Seconds into the captions the clip starts, after a head trim. */
  offset: number;
  file: string;
  version: string;
  captions: Captions;
  frame: CaptionsFrame;
}

/**
 * The captions clips in a composition: hosts marked as a captions track whose file Cutroom wrote.
 * Other scenes and files that cannot be read as captions are not captions, unless `strict`:
 * then a captions track whose file is missing or unreadable refuses, since it may be one of these.
 */
export async function placedCaptions(
  project: Project,
  sourceFile: string,
  source: string | ParsedComposition,
  strict = false,
): Promise<PlacedCaptions[]> {
  // A caller that has parsed the composition already passes the parse.
  const hosts =
    typeof source === "string"
      ? [
          ...parseSourceDocument(source).document.querySelectorAll(
            `[data-track-kind="${CAPTIONS_TRACK_KIND}"][data-composition-src]`,
          ),
        ].map((host) => (name: string) => host.getAttribute(name))
      : [...source.elements.values()]
          .filter(
            ({ attrs }) =>
              attrs["data-track-kind"] === CAPTIONS_TRACK_KIND &&
              attrs["data-composition-src"] !== undefined,
          )
          .map(
            ({ attrs }) =>
              (name: string) =>
                attrs[name] ?? null,
          );
  const placed: PlacedCaptions[] = [];
  for (const attribute of hosts) {
    const id = attribute("id");
    const file = localMediaPath(sourceFile, attribute("data-composition-src")!);
    if (!file || file.startsWith("../") || !id) continue;
    const written = await readSource(project, file).catch(() => null);
    const read = written && readCaptions(written.content);
    if (strict && !read)
      throw new HttpError(
        409,
        `The captions file ${file} is missing or was changed outside Cutroom, so it cannot be read back. Undo that change, or remove its captions clip, then try again.`,
      );
    if (!written || !read) continue;
    const number = (name: string) => Number(attribute(name) ?? "0");
    placed.push({
      clipId: id,
      start: number("data-start"),
      duration: number("data-duration"),
      offset: number(
        attribute("data-playback-start") !== null
          ? "data-playback-start"
          : "data-media-start",
      ),
      file,
      version: written.version,
      ...read,
    });
  }
  return placed;
}

/** What a composition's root says about its frame and length, as captions need them. */
export function compositionFrame(html: string) {
  const root = parseSourceDocument(html).document.querySelector(
    "[data-composition-id]",
  );
  const fps = parseFpsWithDefault(root?.getAttribute("data-fps") ?? undefined);
  if (!root || !fps.ok)
    throw new HttpError(
      422,
      "Captions need a composition with a valid frame rate.",
    );
  const size = (name: string) => {
    const value = Number(root.getAttribute(name));
    return Number.isFinite(value) && value > 0 ? value : null;
  };
  // Without a usable size, captions lay out for 1920 x 1080; without a length, to their last line.
  return {
    fps: fps.value,
    width: size("data-width") ?? 1920,
    height: size("data-height") ?? 1080,
    duration: size("data-duration") ?? Infinity,
  };
}

/** Caption words whose text differs from the transcript's, by word id. */
export function captionEdits(
  captions: Captions,
  transcript: Pick<Transcript, "words">,
) {
  const original = new Map(
    transcript.words.map((word) => [word.id, captionText(word.text)]),
  );
  const edits = new Map(
    Object.entries(captions.edits).filter(
      ([id, text]) => original.has(id) && original.get(id) !== text,
    ),
  );
  for (const { words } of captions.groups)
    for (const { id, text } of words) {
      if (!original.has(id)) continue;
      // The displayed text is authoritative for words still present in the file.
      if (original.get(id) === text) edits.delete(id);
      else edits.set(id, text);
    }
  return edits;
}

/**
 * Captions for the transcript's words where they now play, and the frames the clip needs to hold
 * them. Lines end by the composition's end; times inside are from the clip's first frame.
 */
export function layoutCaptions(
  view: TranscriptView,
  style: CaptionStyle,
  edits: ReadonlyMap<string, string>,
  composition: { fps: Fps; width: number; height: number; duration: number },
  wordTransforms: Captions["wordTransforms"] = {},
) {
  const words = view.words
    .flatMap((word) =>
      // A cut word can keep a sliver where a timeline edit rounded its piece to whole frames.
      word.cut ||
      word.timelineStart === null ||
      word.timelineEnd === null ||
      word.timelineEnd - word.timelineStart < SLIVER
        ? []
        : [
            {
              id: word.id,
              text: edits.get(word.id) ?? captionText(word.text),
              start: word.timelineStart,
              end: word.timelineEnd,
            },
          ],
    )
    .filter((word) => word.text && word.start < composition.duration)
    .sort((a, b) => a.start - b.start);
  const groups = groupWords(words, composition).map((group) => ({
    ...group,
    end: Math.min(group.end, composition.duration),
  }));
  const captions: Captions = {
    style,
    transcriptId: view.id,
    edits: Object.fromEntries(edits),
    wordTransforms,
    groups: [],
  };
  if (!groups.length) return { captions, placement: null };
  const { fps } = composition;
  // The clip starts on the frame showing the first word and ends after the last line.
  const startFrame = Math.floor((groups[0]!.start * fps.num) / fps.den + 1e-6);
  const endFrame = Math.max(startFrame + 1, toFrames(groups.at(-1)!.end, fps));
  const offset = toSeconds(startFrame, fps);
  const at = (time: number) => canonicalSeconds(Math.max(0, time - offset));
  captions.groups = groups
    .map((group) => ({
      start: at(group.start),
      end: at(group.end),
      words: group.words.map((word) => ({
        id: word.id,
        text: word.text,
        start: at(word.start),
      })),
    }))
    .filter((group) => group.end > group.start);
  return {
    captions,
    placement: { startFrame, durationFrames: endFrame - startFrame },
  };
}

/** Whether two layouts show the same words over the same frames. */
const sameCaptions = (a: Captions, b: Captions) =>
  a.style === b.style &&
  a.groups.length === b.groups.length &&
  a.groups.every((group, index) => {
    const other = b.groups[index]!;
    return (
      Math.abs(group.start - other.start) < 0.001 &&
      Math.abs(group.end - other.end) < 0.001 &&
      group.words.length === other.words.length &&
      group.words.every(
        (word, wordIndex) =>
          word.id === other.words[wordIndex]!.id &&
          word.text === other.words[wordIndex]!.text &&
          Math.abs(word.start - other.words[wordIndex]!.start) < 0.001,
      )
    );
  });

/** The editor's and agents' view of placed captions, with lines in composition time. */
export function captionsView(
  placed: PlacedCaptions,
  transcript: Transcript,
  sourceFile: string,
  html: string,
  timeline: Timeline,
): CaptionsView {
  const composition = compositionFrame(html);
  const edits = captionEdits(placed.captions, transcript);
  let stale = true;
  try {
    const view = transcriptView(transcript, timeline);
    const layout = layoutCaptions(
      view,
      placed.captions.style,
      edits,
      composition,
      placed.captions.wordTransforms,
    );
    const placement = layout.placement;
    stale = !sameCaptions(layout.captions, placed.captions);
    if (placement)
      stale ||=
        Math.abs(
          placed.start - toSeconds(placement.startFrame, composition.fps),
        ) > 0.0005 ||
        Math.abs(
          placed.duration -
            toSeconds(placement.durationFrames, composition.fps),
        ) > 0.0005 ||
        placed.offset !== 0;
  } catch (error) {
    // A transcript whose clip left the timeline has nothing to follow; its captions stay as written.
    if (!(error instanceof HttpError)) throw error;
  }
  const end = placed.start + placed.duration;
  return {
    transcriptId: transcript.id,
    sourceFile,
    file: placed.file,
    clipId: placed.clipId,
    style: placed.captions.style,
    stale,
    cues: placed.captions.groups.flatMap((group) => {
      const start = Math.max(
        placed.start,
        placed.start + group.start - placed.offset,
      );
      const stop = Math.min(end, placed.start + group.end - placed.offset);
      return stop > start
        ? [
            {
              start: canonicalSeconds(start),
              end: canonicalSeconds(stop),
              text: group.words.map((word) => word.text).join(" "),
            },
          ]
        : [];
    }),
    edits: Object.fromEntries(edits),
    wordTransforms: placed.captions.wordTransforms,
  };
}

/** The file write that replaces placed captions with `captions`, keeping their frame. */
export async function captionsWrite(
  project: Project,
  placed: PlacedCaptions,
  captions: Captions,
  duration = placed.duration,
): Promise<FileMutationInput> {
  const source = await readSource(project, placed.file);
  if (source.version !== placed.version)
    throw new HttpError(409, "The captions file changed. Try again.");
  return {
    sourceFile: placed.file,
    absPath: await projectWritePath(project, placed.file),
    before: source.content,
    after: renderCaptions(captions, placed.frame, duration),
    expectedVersion: source.version,
  };
}

/**
 * Rewrites a transcript's placed captions to follow its words where they play now, in the
 * composition `html`: the file gets the new lines, and the clip moves to hold them from their
 * first frame. Returns null when the composition has no readable captions of this transcript.
 */
export async function followTranscript(
  project: Project,
  transcript: Transcript,
  sourceFile: string,
  html: string,
  settings: TimelineSettings,
  style?: CaptionStyle,
  /** Clip ids before the edit these captions follow; a captions piece with a new id is its split. */
  before?: ReadonlySet<string>,
  /**
   * The words a re-import replaced. Their ids name other words now, so the corrections and
   * transforms kept by those ids go; `cleared` counts the words that had any.
   */
  replaced?: Transcript["words"],
): Promise<{
  html: string;
  files: FileMutationInput[];
  cleared: number;
} | null> {
  const [placed, ...pieces] = (
    await placedCaptions(project, sourceFile, html, replaced !== undefined)
  )
    .filter((item) => item.captions.transcriptId === transcript.id)
    .toSorted((a, b) => a.start - b.start);
  if (!placed) return null;
  // A duplicated timeline gives each piece of split captions its own file. New words replace
  // every one of them, or the others would show the old words by ids that now name others.
  const others = replaced
    ? [
        ...new Map(
          pieces
            .filter((piece) => piece.file !== placed.file)
            .map((piece) => [piece.file, piece]),
        ).values(),
      ]
    : [];
  const composition = compositionFrame(html);
  const { fps } = composition;
  const { parsed } = await readTimeline(project, sourceFile, html, settings);
  const view = transcriptView(transcript, parsed.timeline);
  const cleared = replaced
    ? new Set(
        [placed, ...others].flatMap(({ captions }) => [
          ...captionEdits(captions, { words: replaced }).keys(),
          ...Object.keys(captions.wordTransforms),
        ]),
      ).size
    : 0;
  const layout = layoutCaptions(
    view,
    style ?? placed.captions.style,
    replaced ? new Map() : captionEdits(placed.captions, transcript),
    composition,
    replaced ? {} : placed.captions.wordTransforms,
  );
  const placement = layout.placement;
  // An edit that opens time inside the captions clip splits it; they follow the words as one clip.
  // A split the owner made stays: its pieces play the file in step, the first from the first line.
  // A piece left holding only time before the first line or after the last has nothing to show,
  // so it goes.
  const split = new Set<string>();
  const kept = [placed];
  for (const piece of pieces) {
    if (piece.file !== placed.file) continue;
    const start = toFrames(piece.start, fps);
    if (before && !before.has(piece.clipId)) split.add(piece.clipId);
    else if (!placement) kept.push(piece);
    else if (start >= placement.startFrame + placement.durationFrames)
      split.add(piece.clipId);
    else if (start <= placement.startFrame && kept.length === 1)
      split.add(kept.splice(0, 1, piece)[0]!.clipId);
    else kept.push(piece);
  }
  // Each piece plays until the next one starts, and the last until the captions end, so a cut
  // and its restore leave every piece as long as it was.
  const spans = placement
    ? kept
        .map((piece, at) => ({
          id: piece.clipId,
          start: at ? toFrames(piece.start, fps) : placement.startFrame,
        }))
        .map((span, at, all) => ({
          ...span,
          end:
            all[at + 1]?.start ??
            placement.startFrame + placement.durationFrames,
        }))
    : [];
  const clips = parsed.timeline.clips
    .filter((clip) => !split.has(clip.id))
    .map((clip) => {
      const span = spans.find(({ id }) => id === clip.id);
      return span
        ? { ...clip, start: span.start, duration: span.end - span.start }
        : clip;
    });
  // The root keeps its tail after the last clip, as it does when a timeline edit moves the end.
  const length = durationAfter(parsed.timeline, clips);
  const whole =
    split.size || length !== parsed.timeline.duration
      ? patchComposition(
          parsed,
          {
            ...parsed.timeline,
            duration: length,
            clips: parsed.timeline.clips.filter((clip) => !split.has(clip.id)),
          },
          new Map(),
        )
      : html;
  const otherFiles = await Promise.all(
    others.map((other) => captionsWrite(project, other, layout.captions)),
  );
  if (!placement)
    return {
      html: whole,
      files: [
        await captionsWrite(project, placed, layout.captions),
        ...otherFiles,
      ],
      cleared,
    };
  let patched: string | null = whole;
  for (const [index, { id, start, end }] of spans.entries())
    patched =
      patched &&
      setElementAttributes(patched, id, [
        ...(index
          ? []
          : ([["data-start", String(toSeconds(start, fps))]] as const)),
        ["data-duration", String(toSeconds(end - start, fps))],
        [
          "data-playback-start",
          index ? String(toSeconds(start - placement.startFrame, fps)) : null,
        ],
        ["data-media-start", null],
      ]);
  if (patched === null)
    throw new HttpError(409, "The captions clip changed. Try again.");
  const duration = toSeconds(placement.durationFrames, fps);
  return {
    html: patched,
    files: [
      await captionsWrite(project, placed, layout.captions, duration),
      ...otherFiles,
    ],
    cleared,
  };
}

/** A new captions file beside `sourceFile`, `compositions/captions.html` unless that is taken. */
export async function createCaptionsFile(
  store: ProjectStore,
  project: Project,
  sourceFile: string,
  html: (id: string) => string,
) {
  const folder = posix.dirname(sourceFile);
  const id = (path: string) => posix.basename(path, ".html");
  const file = await store.createFile(
    project,
    Array.from({ length: 99 }, (_, index) =>
      posix.join(
        folder,
        "compositions",
        `${index ? `captions-${index + 1}` : "captions"}.html`,
      ),
    ),
    (path) => html(id(path)),
  );
  if (!file)
    throw new HttpError(
      409,
      "Too many captions files. Remove unused ones from compositions/.",
    );
  return { id: id(file), file };
}
