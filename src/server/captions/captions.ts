import { CLIP_HIDDEN_ATTR } from "@hyperframes/core/studio-preview-mark";
import { parseCss } from "@hyperframes/parsers/postcss";
import { parseSourceDocument } from "@hyperframes/studio-server";
import { z } from "zod";
import { HttpError } from "../../shared/errors";
import {
  CAPTION_COLORS,
  CaptionsSchema,
  captionPaint,
} from "../../shared/captions";
import type {
  CaptionLayout,
  CaptionStyle,
  Captions,
  CaptionWordTransform,
} from "../../shared/captions";
import { canonicalSeconds } from "../../shared/timeline/apply";
import { PROJECT_FONT } from "../../shared/fonts";
import { cueOf, spaceBetween } from "../../shared/joinWords";
import { SENTENCE_END } from "../../shared/repeats";
import { captionInset } from "../../shared/safeZones";
import { declaredFonts, defaultFontFamily } from "../timeline/titles";
import { escapeHtml, wordChoices } from "./wordChoices";

/** Marks a captions composition's root; the value is the file format's version. */
export const CAPTIONS_ATTRIBUTE = "data-cutroom-captions";
const CAPTIONS_VERSION = "1";

/** A word placed on the timeline, in seconds of the composition it plays in. */
export interface TimedWord {
  id: string;
  text: string;
  start: number;
  end: number;
  /** Where another clip with sound starts, on the last word before the timeline cuts away and back. */
  cutAwayAt?: number;
}

/** The composition a captions file renders into. */
export interface CaptionsFrame {
  /** The captions composition id, `[a-z0-9-]`, also the scope of its stylesheet. */
  id: string;
  width: number;
  height: number;
}

/** A silence this long between words starts a new line. */
export const PAUSE = 0.5;
/** How long a line stays up after its last word, unless the next line starts sooner. */
export const HOLD = 0.6;
const CLAUSE_END = /[,;:–—，、；：،؛]["'”’)\]」』）]*$/;

/** Words split before each word for which `breaks` is true. */
const runs = (
  words: readonly TimedWord[],
  breaks: (previous: TimedWord, word: TimedWord) => boolean,
) =>
  words.reduce<TimedWord[][]>((all, word) => {
    const run = all.at(-1);
    if (run && !breaks(run.at(-1)!, word)) run.push(word);
    else all.push([word]);
    return all;
  }, []);

/**
 * A phrase in the fewest lines that fit `maxChars`, as even in length as they can be, ending
 * lines at clause ends where that costs little balance. A word longer than a line has its own.
 */
function breakLines(
  phrase: readonly TimedWord[],
  maxChars: number,
  maxWords: number,
) {
  // Where each word starts in the phrase, so any run's length is one subtraction.
  const offsets = [0];
  for (const { text } of phrase)
    offsets.push(offsets.at(-1)! + text.length + 1);
  const length = (from: number, to: number) =>
    offsets[to]! - offsets[from]! - 1;
  const fits = (from: number, to: number) =>
    to - from === 1 || (to - from <= maxWords && length(from, to) <= maxChars);
  // The fewest lines, as filling each line in turn finds them.
  let count = 0;
  for (let from = 0; from < phrase.length; count++) {
    let to = from + 1;
    while (to < phrase.length && fits(from, to + 1)) to++;
    from = to;
  }
  if (count <= 1) return [[...phrase]];
  const average = length(0, phrase.length) / count;
  const clauseBonus = (maxChars / 3) ** 2;
  // cost[to] is the best layout of the words before `to`; an extra line outweighs any balance.
  const cost = [0, ...phrase.map(() => Infinity)];
  const start = phrase.map(() => 0);
  for (let to = 1; to <= phrase.length; to++)
    for (let from = to - 1; from >= 0 && fits(from, to); from--) {
      const value =
        cost[from]! +
        1e6 +
        (length(from, to) - average) ** 2 -
        (to < phrase.length && CLAUSE_END.test(phrase[to - 1]!.text)
          ? clauseBonus
          : 0);
      if (value < cost[to]!) {
        cost[to] = value;
        start[to - 1] = from;
      }
    }
  const lines: TimedWord[][] = [];
  for (let to = phrase.length; to > 0; to = start[to - 1]!)
    lines.unshift(phrase.slice(start[to - 1], to));
  return lines;
}

const endsLine = (previous: TimedWord, word: TimedWord) =>
  word.start - previous.end >= PAUSE ||
  SENTENCE_END.test(previous.text) ||
  cueOf(previous.id) !== cueOf(word.id);

/**
 * The words as they read when `groupWords` last broke these lines. A word corrected since kept
 * its line, so in each phrase the corrected words read as now or as spoken, whichever gives
 * these breaks. A phrase no reading explains comes back as it reads now.
 */
export function wordsWhenBroken(
  words: readonly TimedWord[],
  spoken: ReadonlyMap<string, string>,
  breaks: ReadonlySet<TimedWord>,
  frame: Pick<CaptionsFrame, "width" | "height">,
  { lines, wordsPerLine }: CaptionLayout = {},
) {
  const corrected = (word: TimedWord) => spoken.get(word.id) !== word.text;
  if (!words.some(corrected)) return words;
  const manual = new Set(lines?.flat());
  return runs(
    words,
    (previous, word) =>
      manual.has(previous.id) !== manual.has(word.id) ||
      (!corrected(previous) && endsLine(previous, word)),
  ).flatMap((phrase) => {
    if (manual.has(phrase[0]!.id)) return phrase;
    const ids = [
      ...new Set(phrase.filter(corrected).map(({ id }) => id)),
    ].slice(0, 8);
    for (let reading = 0; reading < 2 ** ids.length; reading++) {
      const asSpoken = new Set(ids.filter((_, bit) => reading & (1 << bit)));
      const read = phrase.map((word) =>
        asSpoken.has(word.id) ? { ...word, text: spoken.get(word.id)! } : word,
      );
      const starts = new Set(
        groupWords(read, frame, { wordsPerLine }).map(({ words }) =>
          read.indexOf(words[0]!),
        ),
      );
      if (
        phrase.every(
          (word, at) => at === 0 || breaks.has(word) === starts.has(at),
        )
      )
        return read;
    }
    return phrase;
  });
}

/**
 * Words in readable lines. A sentence end, a pause, or the end of an imported subtitle cue
 * always ends a line, and the words between are broken into lines that fit the caption safe
 * area. Each line shows from its first word until a short hold after its last one (an imported
 * cue keeps its own end), and never overlaps the next. Where the timeline cuts away from the
 * words' file to another clip with sound and later back, the line ends at the cut.
 */
export function groupWords(
  words: readonly TimedWord[],
  frame: Pick<CaptionsFrame, "width" | "height">,
  layout: CaptionLayout = {},
) {
  // The font scales with the shorter side, so square and vertical frames fit the same text.
  const maxChars = Math.min(
    42,
    Math.floor(24 * Math.max(1, frame.width / frame.height)),
  );
  const automatic = (words: readonly TimedWord[]) =>
    runs(words, endsLine).flatMap((phrase) =>
      breakLines(phrase, maxChars, layout.wordsPerLine ?? Infinity),
    );
  const chosen = new Map<string, number>();
  layout.lines?.forEach((ids, line) => {
    for (const id of ids) chosen.set(id, line);
  });
  const lines = chosen.size
    ? runs(words, (a, b) => chosen.get(a.id) !== chosen.get(b.id)).flatMap(
        (line) => (chosen.has(line[0]!.id) ? [line] : automatic(line)),
      )
    : automatic(words);
  return lines.map((line, index) => {
    const start = line[0]!.start;
    const next = lines[index + 1]?.[0]!.start ?? Infinity;
    // An imported cue already ends where its author wanted.
    const hold = cueOf(line.at(-1)!.id) ? 0 : HOLD;
    const end =
      layout.hold && Number.isFinite(next)
        ? next
        : Math.min(Math.max(...line.map((word) => word.end)) + hold, next);
    const cutAwayAt = line.at(-1)!.cutAwayAt ?? Infinity;
    return {
      start,
      end: Math.max(Math.min(end, cutAwayAt), start + 0.001),
      ...(cutAwayAt < end && { cutAway: true }),
      words: line,
    };
  });
}

const RIGHT_TO_LEFT = /[\p{scx=Hebr}\p{scx=Arab}\p{scx=Syrc}\p{scx=Thaa}]/u;

const captionWeight = (style: CaptionStyle) => (style === "plain" ? 600 : 700);

export const LINE_HEIGHT = 1.25;

const WIDE_ANCHOR = "top:calc(100% - 2.5em);min-height:2.5em;align-content:end";

const defaultSize = (frame: CaptionsFrame) =>
  Math.round(Math.min(frame.width, frame.height) * 0.056);

export function captionLayout(
  { groups, layout }: Captions,
  frame: CaptionsFrame,
) {
  const shown = groups.map(({ words }) => words.map(({ id }) => id));
  let lines = layout?.lines;
  if (lines) {
    const visible = new Set(shown.flat());
    const placed = lines
      .map((line) => line.filter((id) => visible.has(id)))
      .filter((line) => line.length);
    if (!Bun.deepEquals(shown, placed)) {
      const byWord = new Map(
        lines.map((line) => [line.find((id) => visible.has(id)), line]),
      );
      lines = shown.map((line) => {
        const chosen = byWord.get(line[0]);
        return chosen &&
          Bun.deepEquals(
            chosen.filter((id) => visible.has(id)),
            line,
          )
          ? chosen
          : line;
      });
    }
  }
  return {
    bottom: layout?.bottom ?? captionInset(frame).bottom,
    fontSize: layout?.fontSize ?? defaultSize(frame),
    hold: layout?.hold ?? false,
    lines: lines ?? shown,
    textColor: layout?.textColor ?? CAPTION_COLORS.textColor,
    highlightColor: layout?.highlightColor ?? CAPTION_COLORS.highlightColor,
    wordsPerLine: layout?.wordsPerLine ?? null,
  };
}

/**
 * The captions stylesheet. Lines sit where `captionInset` puts them, the zone the viewer's
 * safe-zone overlay draws.
 *
 * Each line runs one clock animation, `--cutroom-caption-t`, from 0 to its length, and its
 * words compare that clock with their own start (`--a`) and length (`--d`). The runtime's CSS
 * adapter seeks each line's clock in the line's own time, so preview and export draw the same
 * frame. Lines the runtime hides leave the layout, so only the lines on screen hold a live
 * animation however long the captions run.
 */
export function captionAppearance(
  { style, font, layout }: Pick<Captions, "style" | "font" | "layout">,
  frame: CaptionsFrame,
  page: string,
) {
  const family =
    font === null
      ? defaultFontFamily(declaredFonts(page))
      : `"${font}",sans-serif`;
  const scope = `[data-composition-id="${frame.id}"]`;
  const size = layout?.fontSize ?? defaultSize(frame);
  const inset = captionInset(frame);
  // A wide frame's lower-third titles rest just above two lines, so lines past the second grow
  // down. A vertical frame's titles sit below its captions, so they grow up, away from them.
  const anchor = frame.width >= frame.height ? WIDE_ANCHOR : "bottom:0";
  const weight = captionWeight(style);
  const { color, backgroundColor } = captionPaint(style, layout ?? {});
  const word = backgroundColor
    ? `background-color:${backgroundColor};color:${color};text-shadow:0 .05em .2em rgb(0 0 0 / calc(.8 - .8 * var(--now))),0 0 .08em rgb(0 0 0 / calc(.9 - .9 * var(--now)))`
    : `color:${color}`;
  // 0 before a time and 1 from it on. The 20 microsecond ramp below each edge absorbs float
  // error in the seeked clock and is far shorter than any frame.
  const reached = (time: string) =>
    `clamp(0, (var(--cutroom-caption-t) - ${time}) / 1s * 100000 + 2, 1)`;
  const css = [
    `@property --cutroom-caption-t{syntax:"<time>";inherits:true;initial-value:0s}`,
    `@keyframes cutroom-caption-clock{from{--cutroom-caption-t:0s}to{--cutroom-caption-t:var(--l)}}`,
    `${scope}{position:absolute;inset:0;overflow:visible;pointer-events:none}`,
    `${scope} .caption-stage{position:absolute;left:${inset.side}%;right:${inset.side}%;top:0;bottom:${layout?.bottom ?? inset.bottom}%}`,
    `${scope} .caption-group{position:absolute;left:0;right:0;${anchor};max-width:100%;margin:0;text-align:center;font-family:${family};font-size:${size}px;line-height:${LINE_HEIGHT};font-weight:${weight};color:${layout?.textColor ?? "#fff"};overflow-wrap:anywhere}`,
    `${scope} .caption-group[${CLIP_HIDDEN_ATTR}]{display:none}`,
    `${scope} .caption-word{display:inline-block;padding:0 .12em;border-radius:.16em;text-shadow:0 .05em .2em rgba(0,0,0,.8),0 0 .08em rgba(0,0,0,.9)}`,
    ...(style !== "plain"
      ? [
          `${scope} .caption-group{animation:cutroom-caption-clock var(--l) linear forwards}`,
          `${scope} .caption-word{--started:${reached("var(--a)")};--now:calc(var(--started) - ${reached("(var(--a) + var(--d))")});${word}}`,
        ]
      : []),
  ].join("\n");
  return { css, preload: `${weight} 1em ${family}` };
}

const seconds = (value: number) => String(canonicalSeconds(value));

function wordTiming(group: Captions["groups"][number], index: number) {
  const word = group.words[index]!;
  const next = group.words[index + 1]?.start ?? group.end;
  return {
    at: canonicalSeconds(Math.max(0, word.start - group.start)),
    length: canonicalSeconds(Math.max(0, next - word.start)),
  };
}

function captionChangeTimes(captions: Captions) {
  return captions.groups.flatMap((group) => {
    const start = canonicalSeconds(group.start);
    const end = start + canonicalSeconds(group.end - group.start);
    return [
      start,
      end,
      ...(captions.style !== "plain"
        ? group.words.flatMap((_, index) => {
            const { at, length } = wordTiming(group, index);
            return [start + at, start + at + length];
          })
        : []),
    ];
  });
}

function wordTransformStyle({
  x = 0,
  y = 0,
  scale,
  rotation,
}: CaptionWordTransform) {
  return [
    x || y ? `;translate:${x}px ${y}px` : "",
    scale === undefined ? "" : `;scale:${scale}`,
    rotation === undefined ? "" : `;rotate:${rotation}deg`,
  ].join("");
}

/**
 * A HyperFrames sub-composition that shows the captions, one timed line after another. Captions
 * with no font of their own use the project font where `page`, the timeline they play in, declares
 * it, and Inter otherwise.
 */
export function renderCaptions(
  captions: Captions,
  frame: CaptionsFrame,
  duration: number,
  page: string,
): string {
  const groups = captions.groups.map((group, line) => {
    const words = group.words.map((word, index) => {
      const { at, length } = wordTiming(group, index);
      const transform = captions.wordTransforms[word.id];
      const style = transform ? wordTransformStyle(transform) : "";
      const joinsNext =
        index + 1 < group.words.length &&
        !spaceBetween(word, group.words[index + 1]!);
      const joinsPrevious =
        index > 0 && !spaceBetween(group.words[index - 1]!, word);
      const padding =
        joinsPrevious || joinsNext
          ? `;padding:0 ${joinsNext ? 0 : ".12em"} 0 ${joinsPrevious ? 0 : ".12em"}`
          : "";
      return `<span class="caption-word" data-word-id="${escapeHtml(word.id)}" style="--a:${at}s;--d:${length}s${padding}${style}">${escapeHtml(word.text)}</span>${joinsNext ? "" : " "}`;
    });
    // Lint and Studio address timed elements by id; the composition id keeps them unique.
    return `<div id="${frame.id}-line-${line + 1}" class="caption-group clip" data-start="${seconds(group.start)}" data-duration="${seconds(group.end - group.start)}"${group.cutAway ? " data-cut-away" : ""} style="--l:${seconds(group.end - group.start)}s"${group.words.some(({ text }) => RIGHT_TO_LEFT.test(text)) ? ' dir="auto"' : ""}>${words.join("").trimEnd()}</div>`;
  });
  const overrides =
    (captions.layout
      ? ` data-caption-layout="${escapeHtml(JSON.stringify(captions.layout))}"`
      : "") + wordChoices(captions.edits, captions.wordTransforms);
  return `<!doctype html>
<html lang="en"><head><meta charset="UTF-8"><title>Captions</title></head>
<body><template>
<style>
${captionAppearance(captions, frame, page).css}
</style>
<div data-composition-id="${frame.id}" data-width="${frame.width}" data-height="${frame.height}" data-duration="${seconds(duration)}" ${CAPTIONS_ATTRIBUTE}="${CAPTIONS_VERSION}" data-caption-style="${captions.style}"${captions.font === null ? "" : ` data-caption-font="${captions.font}"`} data-caption-transcript="${escapeHtml(captions.transcriptId)}"${overrides}>
<div class="caption-stage">
${groups.join("\n")}
</div>
</div>
</template></body></html>
`;
}

const unreadable = () =>
  new HttpError(
    409,
    "The captions file was changed outside Cutroom, so it cannot be read back. Undo that change, or remove the captions clip and add captions again.",
  );

function captionsRoot(html: string) {
  const template = parseSourceDocument(html).document.querySelector("template");
  if (!template) return null;
  return parseSourceDocument(template.innerHTML).document.querySelector(
    `[${CAPTIONS_ATTRIBUTE}]`,
  );
}

/** The same captions file, hand edits and all, under another composition id and transcript. */
export function copyCaptions(html: string, id: string, transcriptId: string) {
  const read = readCaptions(html);
  if (!read) return null;
  const from = read.frame.id;
  return html
    .replace(
      new RegExp(`(data-composition-id=["'])${from}(?=["'])`, "g"),
      `$1${id}`,
    )
    .replace(new RegExp(`(["'#])${from}(?=-line-\\d)`, "g"), `$1${id}`)
    .replace(
      `data-caption-transcript="${escapeHtml(read.captions.transcriptId)}"`,
      () => `data-caption-transcript="${escapeHtml(transcriptId)}"`,
    );
}

const STYLESHEET_END = "\n</style>\n";

/** Each stylesheet Cutroom has given these captions, newest first. */
function stylesheets(captions: Captions, frame: CaptionsFrame, page: string) {
  const { css } = captionAppearance(captions, frame, page);
  // The timeline can declare or lose the project font after its captions were written.
  const families =
    captions.font === null
      ? [defaultFontFamily([PROJECT_FONT]), defaultFontFamily([])]
      : [`"${captions.font}",sans-serif`];
  const now = families.map((family) =>
    css.replace(/font-family:[^;]+;/, () => `font-family:${family};`),
  );
  // Before 11 December 2026 every line grew up from the bottom, whatever the frame's shape.
  const low = now.map((sheet) => sheet.replace(WIDE_ANCHOR, "bottom:0"));
  if (captions.font !== null) return [...now, ...low];
  const plain = low[0]!.replace(/font-family:[^;]+;/, "");
  return [...now, ...low, plain];
}

/**
 * Lines as they were written before 1 January 2027: every script left to right, with a space
 * between all words.
 */
const withoutScripts = (html: string) =>
  html
    .replaceAll(' dir="auto">', ">")
    .replaceAll(/(;--d:[\d.]+s);padding:[\d.em ]+/g, "$1")
    .replaceAll(
      '</span><span class="caption-word"',
      '</span> <span class="caption-word"',
    );

/**
 * Whether Cutroom wrote this file as it stands: rendering what it reads back gives the same
 * bytes, as this version draws captions or as an earlier one did.
 */
export function writtenByCutroom(
  source: string,
  {
    captions,
    frame,
    fileDuration,
  }: NonNullable<ReturnType<typeof readCaptions>>,
  page: string,
) {
  const rendered = renderCaptions(captions, frame, fileDuration, page);
  const now = source.includes(" data-caption-layout=")
    ? rendered
    : rendered.replace(/ data-caption-layout="[^"]*"/, "");
  if (source === now) return true;
  const [head, body] = now.split(STYLESHEET_END);
  const open = head!.slice(0, head!.indexOf("<style>\n") + "<style>\n".length);
  if (!source.startsWith(open)) return false;
  const [written, markup] = source.slice(open.length).split(STYLESHEET_END);
  if (markup === body || markup === withoutScripts(body!))
    return stylesheets(captions, frame, page).includes(written!);
  // Before 10 December 2026 each word ran its own animation, so lines carried no clock.
  return (
    markup === body!.replaceAll(/ style="--l:[\d.]+s"/g, "") &&
    written === wordAnimations(captions.style, frame)
  );
}

const STYLESHEET = /(?<=<style>\n)[^]*?(?=\n<\/style>\n)/;

export const withStylesheet = (html: string, css: string) =>
  html.replace(STYLESHEET, () => css);

/**
 * The stylesheet someone gave a captions file whose lines are still as Cutroom writes them, which
 * new lines can take as it is. Undefined when Cutroom wrote the stylesheet, when more than it
 * changed, or when it styles lines by number, as new lines number differently.
 */
export function handStylesheet(
  source: string,
  {
    captions,
    frame,
    fileDuration,
  }: NonNullable<ReturnType<typeof readCaptions>>,
  page: string,
) {
  const css = STYLESHEET.exec(source)?.[0];
  if (
    !css ||
    /-line-\d|:nth-/.test(css) ||
    stylesheets(captions, frame, page).includes(css)
  )
    return;
  const written = renderCaptions(captions, frame, fileDuration, page);
  const ours = withStylesheet(written, css);
  return [ours, withoutScripts(ours)].some(
    (html) =>
      source === html ||
      source === html.replace(/ data-caption-layout="[^"]*"/, ""),
  )
    ? css
    : undefined;
}

/** The stylesheet of captions written before their lines ran one clock. */
function wordAnimations(style: CaptionStyle, frame: CaptionsFrame) {
  const scope = `[data-composition-id="${frame.id}"]`;
  const inset = captionInset(frame);
  const accent = "#ffd54a";
  const word = {
    karaoke:
      "animation-name:cutroom-caption-ahead,cutroom-caption-now;animation-duration:var(--a),var(--d);animation-delay:0s,var(--a);animation-timing-function:linear",
    highlight:
      "animation-name:cutroom-caption-mark;animation-duration:var(--d);animation-delay:var(--a);animation-timing-function:linear",
    plain: "",
  }[style];
  return [
    "@keyframes cutroom-caption-ahead{from,to{color:rgba(255,255,255,.5)}}",
    `@keyframes cutroom-caption-now{from,to{color:${accent}}}`,
    `@keyframes cutroom-caption-mark{from,to{background-color:${accent};color:#111;text-shadow:none}}`,
    `${scope}{position:absolute;inset:0;overflow:visible;pointer-events:none}`,
    `${scope} .caption-stage{position:absolute;left:${inset.side}%;right:${inset.side}%;top:0;bottom:${inset.bottom}%}`,
    `${scope} .caption-group{position:absolute;left:0;right:0;bottom:0;max-width:100%;margin:0;text-align:center;font-size:${Math.round(Math.min(frame.width, frame.height) * 0.056)}px;line-height:1.25;font-weight:${captionWeight(style)};color:#fff;overflow-wrap:anywhere}`,
    `${scope} .caption-word{display:inline-block;padding:0 .12em;border-radius:.16em;text-shadow:0 .05em .2em rgba(0,0,0,.8),0 0 .08em rgba(0,0,0,.9);${word}}`,
  ].join("\n");
}

/**
 * A captions file changed by hand with what differs between two renderings of its captions, and
 * nothing else. Null when a line that must change is not there as Cutroom wrote it.
 */
export function carryChange(source: string, from: string, to: string) {
  const lines = source.split("\n");
  const [before, after] = [from, to].map((html) =>
    html.split(STYLESHEET_END).map((part) => part.split("\n")),
  );
  for (const [part, old] of before!.entries()) {
    const next = after![part]!;
    for (let index = 0; index < Math.max(old.length, next.length); index++) {
      if (old[index] === next[index]) continue;
      // Only the stylesheet's end grows or shrinks, as a style with moving words adds rules.
      const anchor = old[index] ?? next[index - 1]!;
      const at = lines.indexOf(anchor);
      if (at < 0 || lines.includes(anchor, at + 1)) return null;
      const line = next[index] === undefined ? [] : [next[index]!];
      if (old[index] === undefined) lines.splice(at + 1, 0, ...line);
      else lines.splice(at, 1, ...line);
    }
  }
  return lines.join("\n");
}

/** Values that pass the schema with their keys in the order the file has them, not the schema's. */
const inSavedOrder = <Schema extends z.ZodType>(schema: Schema) =>
  z.custom<z.infer<Schema>>((value) => schema.safeParse(value).success);

const SavedCaptionsSchema = CaptionsSchema.extend({
  layout: inSavedOrder(CaptionsSchema.shape.layout),
  wordTransforms: inSavedOrder(CaptionsSchema.shape.wordTransforms).default({}),
});

export class CaptionTimingError extends HttpError {
  constructor(
    readonly transcriptId: string | null,
    message: string,
  ) {
    super(409, message);
  }
}

function wordDelay(style: string) {
  // Avoid constructing a CSS tree for every word in an unedited transcript.
  const generated =
    /^--a:(\d+(?:\.\d+)?)s;--d:[\d.]+s(?:;padding:[\d.em ]+)?$/.exec(style);
  if (generated) return Number(generated[1]);

  let value = "";
  let important = false;
  try {
    for (const node of parseCss(style).nodes) {
      if (node.type !== "decl" || node.prop !== "--a") continue;
      if (important && !node.important) continue;
      value = node.value.trim();
      important = !!node.important;
    }
  } catch {
    return null;
  }
  const time = /^([+-]?(?:\d*\.)?\d+(?:e[+-]?\d+)?)(ms|s)$/i.exec(value);
  if (!time) return null;
  const amount = Number(time[1]);
  return time[2]!.toLowerCase() === "ms" ? amount / 1000 : amount;
}

/**
 * Captions from a file Cutroom wrote, or null for any other composition. A file that claims to be
 * captions must pass the same schema Cutroom writes from, or it is refused rather than guessed.
 */
export function readCaptions(
  html: string,
  file = "the captions file",
): { captions: Captions; frame: CaptionsFrame; fileDuration: number } | null {
  const root = captionsRoot(html);
  if (!root) return null;
  const id = root.getAttribute("data-composition-id") ?? "";
  const width = Number(root.getAttribute("data-width"));
  const height = Number(root.getAttribute("data-height"));
  if (
    root.getAttribute(CAPTIONS_ATTRIBUTE) !== CAPTIONS_VERSION ||
    !/^[a-z0-9-]{1,80}$/.test(id) ||
    !(width > 0 && height > 0)
  )
    throw unreadable();
  const readOverrides = (name: string): unknown => {
    const raw = root.getAttribute(name);
    if (raw === null) return undefined;
    try {
      return JSON.parse(raw);
    } catch {
      throw unreadable();
    }
  };
  const transcriptId = root.getAttribute("data-caption-transcript");
  const parsed = SavedCaptionsSchema.safeParse({
    layout: readOverrides("data-caption-layout"),
    edits: readOverrides("data-caption-word-edits"),
    wordTransforms: readOverrides("data-caption-word-transforms"),
    style: root.getAttribute("data-caption-style"),
    font: root.getAttribute("data-caption-font"),
    transcriptId,
    groups: [...root.querySelectorAll(".caption-group")].map((group) => {
      const start = Number(group.getAttribute("data-start"));
      return {
        start,
        end: canonicalSeconds(
          start + Number(group.getAttribute("data-duration")),
        ),
        cutAway: group.hasAttribute("data-cut-away") || undefined,
        words: [...group.querySelectorAll(".caption-word")].map((word) => {
          const id = word.getAttribute("data-word-id");
          const text = word.textContent;
          const delay = wordDelay(word.getAttribute("style") ?? "");
          if (delay === null || !Number.isFinite(delay))
            throw new CaptionTimingError(
              transcriptId,
              `Cannot read the delay for "${text}"${id ? ` (${id})` : ""} in ${file}. Set --a to the time from the start of the line, in seconds or milliseconds (for example, 0.5s or 500ms).`,
            );
          return { id, text, start: canonicalSeconds(start + delay) };
        }),
      };
    }),
  });
  if (!parsed.success) throw unreadable();
  return {
    captions: parsed.data,
    frame: { id, width, height },
    fileDuration: Number(root.getAttribute("data-duration")),
  };
}

export function generatedCaptionChanges(
  source: string,
  page: string,
  id: string | undefined,
) {
  const read = readCaptions(source);
  if (!read) return;
  const { captions, frame, fileDuration } = read;
  if (
    frame.id === id &&
    Number.isFinite(fileDuration) &&
    source === renderCaptions(captions, frame, fileDuration, page)
  )
    return captionChangeTimes(captions);
}
