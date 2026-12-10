import { Hono } from "hono";
import { z } from "zod";
import type { Project, Transcript, TranscriptWord } from "../../shared/project";
import { HttpError } from "../../shared/errors";
import { localMediaPath } from "../../shared/media";
import { resolveClip } from "../../shared/timeline/clipTiming";
import {
  add,
  decimalFraction,
  frames,
  secondsAtSource,
  secondsOf,
  sourceAt,
  sourceSeconds,
  subtract,
} from "../../shared/timeline/piece";
import { isAudioKind } from "../../shared/timeline/schema";
import type { ExactTime } from "../../shared/timeline/piece";
import type { Clip, Fps, Timeline } from "../../shared/timeline/schema";
import { formatTimecode } from "../../shared/timeline/timecode";
import { mixHides, mixSilences, trackMix } from "../../shared/timeline/tracks";
import { readLevels } from "../media/levels";
import type { Levels } from "../media/levels";
import type { MediaService } from "../media/service";
import { canonicalProjectPath } from "../projects/path";
import type { ProjectStore } from "../projects/store";
import type { createTimelineRoutes } from "./routes";

/** How much sound either side of an edge its level covers. */
const EDGE = decimalFraction(0.04);
/** A level above this at an edge is heard as a click or a clipped sound. */
const LOUD_DB = -40;
const PAGE_SIZE = 100;
const NEAR = 1e-6;

export const JoinsQuerySchema = z.object({
  composition: z.string().default("index.html"),
  from: z.coerce.number().int().nonnegative().optional(),
  to: z.coerce.number().int().positive().optional(),
  all: z.stringbool().default(false),
  page: z.coerce.number().int().min(1).default(1),
});

/** A source's peaks, or why its joins have no level. */
type Sound = { levels: Levels } | { missing: string };

const ms = (seconds: number) => Math.round(seconds * 1000);

/** A transcript's words in source order, with the latest end so far, since words can overlap. */
type Script = { words: readonly TranscriptWord[]; reach: Float64Array };

function script(words: readonly TranscriptWord[]): Script {
  const reach = new Float64Array(words.length);
  words.forEach((word, index) => {
    reach[index] = Math.max(word.end, index ? reach[index - 1]! : -Infinity);
  });
  return { words, reach };
}

/** The first word starting at or after a source time. */
function firstAtOrAfter(words: readonly TranscriptWord[], source: number) {
  let low = 0;
  let high = words.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (words[middle]!.start < source - NEAR) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** One clip's side of a join: its level, the word its edge cuts and the pause it keeps. */
function measureSide(
  clip: Clip,
  edge: "out" | "in",
  fps: Fps,
  sound: Sound,
  transcript: Script | undefined,
) {
  // Source times here run on without wrapping; a loop's pass \`k\` plays its window shifted by k lengths.
  const line = resolveClip(clip, fps);
  const start = frames(clip.start, fps);
  const end = frames(clip.start + clip.duration, fps);
  const at = edge === "out" ? end : start;
  const inner =
    edge === "out"
      ? secondsOf(subtract(end, EDGE)) < secondsOf(start)
        ? start
        : subtract(end, EDGE)
      : secondsOf(add(start, EDGE)) > secondsOf(end)
        ? end
        : add(start, EDGE);
  const sourceOf = (position: ExactTime) =>
    sourceSeconds(sourceAt(line, position));
  const first = sourceOf(start);
  const last = sourceOf(end);
  const loop =
    clip.loop && clip.sourceDuration !== null && clip.sourceDuration > first
      ? clip.sourceDuration - first
      : Infinity;
  /**
   * The pass a source time is in; an interval's end belongs to the pass it ends. A time within a
   * billionth of a pass of a wrap is on it, since seconds here are rounded from exact times.
   */
  const pass = (source: number, closing: boolean) => {
    if (loop === Infinity) return 0;
    const passes = (source - first) / loop;
    return closing
      ? Math.max(0, Math.ceil(passes - 1e-9) - 1)
      : Math.floor(passes + 1e-9);
  };
  const level = () => {
    if (!("levels" in sound)) return { levelDb: null, peaks: sound.missing };
    const [from, to] = [sourceOf(inner), sourceOf(at)].sort((a, b) => a - b);
    // A window as long as the loop hears all of it.
    if (to! - from! >= loop)
      return { levelDb: sound.levels.peak(first, first + loop) };
    let levelDb = -Infinity;
    for (let cycle = pass(from!, false); cycle <= pass(to!, true); cycle++) {
      const shift = cycle * loop || 0;
      levelDb = Math.max(
        levelDb,
        sound.levels.peak(
          Math.max(from!, first + shift) - shift,
          Math.min(to!, first + shift + loop) - shift,
        ),
      );
    }
    return { levelDb };
  };
  const side = { clipId: clip.id, src: clip.src, ...level() };
  if (!transcript) return { ...side, word: null, gapMs: null };
  const { words, reach } = transcript;
  const edgeSource = sourceOf(at);
  const shift = pass(edgeSource, edge === "out") * loop || 0;
  const source = edgeSource - shift;
  const next = firstAtOrAfter(words, source);
  if (next && reach[next - 1]! > source + NEAR) {
    // The word losing most to the edge, of those it passes through.
    let lostMs = 0;
    let cut: TranscriptWord | undefined;
    for (
      let index = next - 1;
      index >= 0 && reach[index]! > source + NEAR;
      index--
    ) {
      const word = words[index]!;
      if (word.end <= source + NEAR) continue;
      const lost = ms(edge === "out" ? word.end - source : source - word.start);
      if (lost <= lostMs) continue;
      lostMs = lost;
      cut = word;
    }
    return {
      ...side,
      word: cut ? { id: cut.id, text: cut.text, lostMs } : null,
      gapMs: 0,
    };
  }
  // The nearest word the clip plays on that side, in this pass or, through a loop, the one before or after.
  const windowEnd = first + loop;
  const latestEnd = (before: number) => {
    const index = firstAtOrAfter(words, Math.min(before, windowEnd)) - 1;
    return index >= 0 && reach[index]! > first
      ? Math.min(reach[index]!, windowEnd)
      : null;
  };
  const earliestStart = (after: number) => {
    const word = words[firstAtOrAfter(words, after)];
    return word && word.start < windowEnd ? word.start : null;
  };
  let neighbour: number | null;
  if (edge === "out") {
    const here = latestEnd(source);
    const before =
      here === null && loop !== Infinity ? latestEnd(Infinity) : null;
    neighbour =
      here !== null
        ? here + shift
        : before !== null
          ? before + shift - loop
          : null;
    if (neighbour !== null && neighbour <= first) neighbour = null;
  } else {
    const here = earliestStart(source);
    const after =
      here === null && loop !== Infinity ? earliestStart(first) : null;
    neighbour =
      here !== null
        ? here + shift
        : after !== null
          ? after + shift + loop
          : null;
    if (neighbour !== null && neighbour >= last) neighbour = null;
  }
  if (neighbour === null) return { ...side, word: null, gapMs: null };
  return {
    ...side,
    word: null,
    gapMs: ms(Math.abs(secondsOf(at) - secondsAtSource(line, neighbour))),
  };
}

type Side = ReturnType<typeof measureSide>;

/**
 * Every place sound starts or stops on a track: a cut between two heard clips, or a clip's edge
 * beside empty time. A cut that plays straight on through its source, as a razor leaves it, is
 * counted as seamless and not listed.
 */
export function timelineJoins(
  timeline: Timeline,
  composition: string,
  transcripts: readonly Transcript[],
  sounds: ReadonlyMap<string, Sound>,
) {
  const { fps } = timeline;
  const mix = trackMix(timeline);
  const scripts = new Map(
    transcripts
      .filter((transcript) => transcript.sourceFile === composition)
      .map((transcript) => [transcript.mediaPath, script(transcript.words)]),
  );
  const untranscribed = new Set<string>();
  const side = (clip: Clip, edge: "out" | "in") => {
    const path = localMediaPath(composition, clip.src!);
    const transcript = path === null ? undefined : scripts.get(path);
    if (!transcript) untranscribed.add(clip.src!);
    return measureSide(
      clip,
      edge,
      fps,
      sounds.get(path ?? "") ?? { missing: "not a project file" },
      transcript,
    );
  };
  const tracks = new Map<number, Clip[]>();
  for (const clip of heardClips(timeline, mix)) {
    const track = tracks.get(clip.track);
    if (track) track.push(clip);
    else tracks.set(clip.track, [clip]);
  }
  const joins: {
    frame: number;
    track: number;
    gapFrames: number;
    out: Side | null;
    in: Side | null;
  }[] = [];
  const seamless: number[] = [];
  for (const [track, clips] of tracks) {
    clips.sort((a, b) => a.start - b.start);
    // The clip whose end is the latest so far: a clip that starts under it overlaps, not joins.
    let last: Clip | undefined;
    for (const clip of clips) {
      const end = last ? last.start + last.duration : 0;
      if (last && clip.start < end) {
        if (clip.start + clip.duration > end) last = clip;
        continue;
      }
      if (!last) {
        if (clip.start > 0)
          joins.push({
            frame: clip.start,
            track,
            gapFrames: clip.start,
            out: null,
            in: side(clip, "in"),
          });
      } else if (clip.start === end && playsOn(last, clip, fps)) {
        seamless.push(end);
      } else {
        joins.push({
          frame: end,
          track,
          gapFrames: clip.start - end,
          out: side(last, "out"),
          in: side(clip, "in"),
        });
      }
      last = clip;
    }
    const end = last!.start + last!.duration;
    if (end < timeline.duration)
      joins.push({
        frame: end,
        track,
        gapFrames: timeline.duration - end,
        out: side(last!, "out"),
        in: null,
      });
  }
  const frameMs = (count: number) => ms((count * fps.den) / fps.num);
  return {
    seamless,
    untranscribed: [...untranscribed],
    joins: joins
      .sort((a, b) => a.frame - b.frame || a.track - b.track)
      .map((join) => {
        const sides = [join.out, join.in].filter((side) => side !== null);
        const flags = [
          ...(sides.some((side) => side.word) ? ["word" as const] : []),
          ...(sides.some(
            (side) => side.levelDb !== null && side.levelDb > LOUD_DB,
          )
            ? ["loud" as const]
            : []),
        ];
        const pauses = sides.map((side) => side.gapMs);
        return {
          frame: join.frame,
          timecode: formatTimecode(join.frame, fps),
          track: join.track,
          ...(join.gapFrames && { gapFrames: join.gapFrames }),
          out: join.out,
          in: join.in,
          silenceMs: pauses.every((pause) => pause !== null)
            ? pauses.reduce(
                (total, pause) => total + pause,
                frameMs(join.gapFrames),
              )
            : null,
          flags,
        };
      }),
  };
}

/** Clips whose sound the mix lets through. */
function heardClips(timeline: Timeline, mix: ReturnType<typeof trackMix>) {
  return timeline.clips.filter(
    (clip) =>
      clip.enabled &&
      clip.src !== null &&
      clip.mediaStart !== null &&
      clip.hasAudio &&
      (clip.kind === "video" || isAudioKind(clip.kind)) &&
      !mixHides(mix, clip) &&
      !mixSilences(mix, clip),
  );
}

/** Whether `after` plays on from where `before` stops in the same source, as a razor leaves it. */
function playsOn(before: Clip, after: Clip, fps: Fps) {
  if (before.src !== after.src || before.loop || after.loop) return false;
  const at = frames(after.start, fps);
  return (
    Math.abs(
      sourceSeconds(sourceAt(resolveClip(before, fps), at)) -
        sourceSeconds(sourceAt(resolveClip(after, fps), at)),
    ) < NEAR
  );
}

/** Each heard file's peaks, as built so far. Asking starts a build but never waits for one. */
async function sounds(
  media: MediaService,
  project: Project,
  composition: string,
  timeline: Timeline,
) {
  const paths = new Set(
    heardClips(timeline, trackMix(timeline)).flatMap(
      (clip) => localMediaPath(composition, clip.src!) ?? [],
    ),
  );
  return new Map(
    await Promise.all(
      [...paths].map(async (path): Promise<[string, Sound]> => {
        try {
          const { artifact, state } = await media.request(
            project,
            path,
            "peaks",
          );
          if (artifact) return [path, { levels: await readLevels(artifact) }];
          return [
            path,
            {
              missing:
                state.status === "failed"
                  ? `peaks failed: ${state.error}`
                  : "peaks building",
            },
          ];
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;
          return [path, { missing: error.message }];
        }
      }),
    ),
  );
}

export function createJoinRoutes(
  store: ProjectStore,
  media: MediaService,
  timelineSnapshot: ReturnType<typeof createTimelineRoutes>["timelineSnapshot"],
) {
  return new Hono().get("/projects/:id/timeline/joins", async (c) => {
    const query = JoinsQuerySchema.safeParse(c.req.query());
    if (!query.success) throw new HttpError(400, z.prettifyError(query.error));
    const { from = 0, to = Infinity, all, page } = query.data;
    const project = await store.get(c.req.param("id"));
    const composition = canonicalProjectPath(query.data.composition);
    const [snapshot, document] = await Promise.all([
      timelineSnapshot(project, composition),
      store.document(project),
    ]);
    if ("error" in snapshot) return c.json({ error: snapshot.error }, 422);
    const measured = timelineJoins(
      snapshot.timeline,
      composition,
      document.transcripts,
      await sounds(media, project, composition, snapshot.timeline),
    );
    const joins = measured.joins.filter(
      (join) => join.frame >= from && join.frame < to,
    );
    const flagged = joins.filter((join) => join.flags.length);
    const listed = all ? joins : flagged;
    const pages = Math.max(1, Math.ceil(listed.length / PAGE_SIZE));
    return c.json({
      composition,
      revision: snapshot.revision,
      summary: {
        joins: joins.length,
        flagged: flagged.length,
        throughWord: flagged.filter((join) => join.flags.includes("word"))
          .length,
        loud: flagged.filter((join) => join.flags.includes("loud")).length,
        unmeasured: joins.filter((join) =>
          [join.out, join.in].some((side) => side && side.levelDb === null),
        ).length,
        seamless: measured.seamless.filter(
          (frame) => frame >= from && frame < to,
        ).length,
      },
      ...(measured.untranscribed.length && {
        untranscribed: measured.untranscribed,
      }),
      listing: all ? "all" : "flagged",
      page,
      pages,
      joins: listed.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
    });
  });
}
