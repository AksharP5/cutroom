import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Page } from "puppeteer-core";
import { z } from "zod";
import type { PictureProblem } from "../../shared/pictureCheck";
import type { Clip, Timeline } from "../../shared/timeline/schema";

/** Frames drawn in one check. Each takes about a tenth of a second. */
const MAX_FRAMES = 200;
/** Text this close to the edge is only its line box crossing it, or a hair of a letter. */
const EDGE_TOLERANCE = 8;

interface AuditWindow extends Window {
  __hyperframesLayoutAudit?(options: {
    time: number;
    faces: boolean;
  }): Record<string, unknown>[];
}

const FoundTextSchema = z.object({
  code: z.string(),
  selector: z.string(),
  text: z.string(),
  clipId: z.string().nullable(),
  otherClipId: z.string().nullable(),
  otherText: z.string(),
  overflow: z.partialRecord(
    z.enum(["left", "right", "top", "bottom"]),
    z.number(),
  ),
});
export type FoundText = z.infer<typeof FoundTextSchema>;

/** HyperFrames' own layout audit, which `hyperframes check` runs in the page the same way. */
const auditPath = join(
  dirname(createRequire(import.meta.url).resolve("hyperframes/package.json")),
  "dist/commands/layout-audit.browser.js",
);

const end = (clip: Clip) => clip.start + clip.duration;

function shownClips({ clips, tracks }: Timeline) {
  const enabled = new Set(
    tracks
      .filter((track) => track.enabled && track.kind === "video")
      .map(({ index }) => index),
  );
  return clips
    .filter(
      (clip) => clip.enabled && !clip.adjustment && enabled.has(clip.track),
    )
    .sort((a, b) => a.start - b.start);
}

/** Stretches of the timeline where no picture, title or graphic is placed. */
export function emptyPicture(timeline: Timeline): PictureProblem[] {
  const problems: PictureProblem[] = [];
  let reach = 0;
  const emptyTo = (to: number) => {
    if (to > reach)
      problems.push({
        code: "empty_picture",
        from: reach,
        to,
        frame: reach,
        clipIds: [],
        message: `Nothing is on screen for ${to - reach} frame${to - reach === 1 ? "" : "s"}.`,
      });
  };
  for (const clip of shownClips(timeline)) {
    if (clip.captions) continue;
    emptyTo(clip.start);
    reach = Math.max(reach, end(clip));
  }
  if (reach > 0) emptyTo(timeline.duration);
  return problems;
}

/**
 * The frames that between them show every title and graphic with everything it shares the screen
 * with, each in the middle of its stretch, when entrances are over. A scene moves inside, so it
 * is looked at in three places too.
 */
export function framesToCheck(timeline: Timeline) {
  const graphics = shownClips(timeline).filter(
    ({ kind }) => kind === "element" || kind === "composition",
  );
  const frames = new Set<number>();
  const starts = [...new Set(graphics.map(({ start }) => start))];
  let shown: Clip[] = [];
  let next = 0;
  for (const [index, start] of starts.entries()) {
    shown = shown.filter((clip) => end(clip) > start);
    while (graphics[next]?.start === start) shown.push(graphics[next++]!);
    const firstEnd = Math.min(...shown.map(end));
    // Another graphic joins these before any leaves, so its own stretch shows them all.
    if ((starts[index + 1] ?? Infinity) < firstEnd) continue;
    frames.add(Math.floor((start + firstEnd) / 2));
  }
  for (const { kind, captions, start, duration } of graphics)
    if (kind === "composition" && !captions)
      for (const part of [0.25, 0.5, 0.75])
        frames.add(start + Math.floor(duration * part));
  const needed = [...frames].sort((a, b) => a - b);
  const checked =
    needed.length <= MAX_FRAMES
      ? needed
      : Array.from(
          { length: MAX_FRAMES },
          (_, index) =>
            needed[Math.floor((index * needed.length) / MAX_FRAMES)]!,
        );
  return { needed: needed.length, checked };
}

/** What HyperFrames' audit finds in the page's text as it stands, with the clips it belongs to. */
export async function readTextProblems(
  page: Page,
  time: number,
  clipIds: string[],
) {
  const loaded = await page.evaluate(
    () => "__hyperframesLayoutAudit" in window,
  );
  if (!loaded) await page.evaluate(await readFile(auditPath, "utf8"));
  const found = await page.evaluate(
    (at: number, ids: string[]) => {
      const clips = new Set(ids);
      const element = (selector: unknown) =>
        typeof selector === "string" ? document.querySelector(selector) : null;
      const clipOf = (inside: Element | null) => {
        for (let node = inside; node; node = node.parentElement)
          if (clips.has(node.id)) return node.id;
        return null;
      };
      const words = (node: Element | null) =>
        (node?.textContent ?? "").replace(/\s+/g, " ").trim();
      const audit = window as AuditWindow;
      return audit.__hyperframesLayoutAudit!({ time: at, faces: false }).map(
        (issue) => {
          const text = element(issue.selector);
          const other = element(issue.containerSelector);
          return {
            code: issue.code,
            selector: issue.selector ?? "",
            text: words(text),
            clipId: clipOf(text),
            otherClipId: clipOf(other),
            otherText: words(other),
            overflow: issue.overflow ?? {},
          };
        },
      );
    },
    time,
    clipIds,
  );
  return z.array(FoundTextSchema).parse(found);
}

const quoted = (text: string) =>
  `"${text.length > 40 ? `${text.slice(0, 39).trimEnd()}…` : text}"`;

/** The audit's findings as problems on clips, each said once however many frames show it. */
export function textProblems(
  timeline: Timeline,
  frames: { frame: number; found: FoundText[] }[],
): PictureProblem[] {
  const clips = new Map(timeline.clips.map((clip) => [clip.id, clip]));
  const seen = new Map<
    string,
    {
      problem: PictureProblem;
      frames: number[];
      overflow: FoundText["overflow"];
      moved: boolean;
    }
  >();
  for (const { frame, found } of frames)
    for (const { code, selector, clipId, ...issue } of found) {
      const clip = clipId === null ? undefined : clips.get(clipId);
      if (!clip) continue;
      const other =
        issue.otherClipId === null ? undefined : clips.get(issue.otherClipId);
      const overlap = code === "content_overlap";
      const { overflow } = issue;
      const past = Object.entries(overflow).filter(
        ([, pixels]) => pixels > EDGE_TOLERANCE,
      );
      if (!overlap && !(code === "canvas_overflow" && past.length)) continue;
      const key = JSON.stringify([
        code,
        clip.id,
        selector,
        overlap && issue.otherText,
      ]);
      const known = seen.get(key);
      if (known) {
        known.frames.push(frame);
        known.moved ||= past.some(
          ([side, pixels]) =>
            Math.abs(
              pixels - (known.overflow[side as keyof typeof overflow] ?? 0),
            ) > 2,
        );
        continue;
      }
      const together = overlap && other ? [clip, other] : [clip];
      seen.set(key, {
        frames: [frame],
        overflow,
        moved: false,
        problem: {
          code: overlap ? "text_overlap" : "text_cut_off",
          from: Math.max(...together.map(({ start }) => start)),
          to: Math.min(...together.map(end)),
          frame,
          clipIds: [...new Set(together.map(({ id }) => id))],
          message: overlap
            ? `${quoted(issue.text)} and ${quoted(issue.otherText)} overlap.`
            : `${quoted(issue.text)} runs past the ${past
                .map(
                  ([side, pixels]) =>
                    `${side} edge by ${Math.round(pixels)} px`,
                )
                .join(" and the ")}.`,
        },
      });
    }
  return [...seen.values()].flatMap(({ problem, frames: at, moved }) => {
    const clip = clips.get(problem.clipIds[0]!)!;
    // Text that only passes the edge, or another line, is a scene's own motion.
    const looked = frames.filter(
      ({ frame }) => frame >= clip.start && frame < end(clip),
    ).length;
    const passing =
      clip.kind === "composition" &&
      !clip.captions &&
      looked > 1 &&
      (moved || at.length < 2);
    return passing ? [] : [problem];
  });
}
