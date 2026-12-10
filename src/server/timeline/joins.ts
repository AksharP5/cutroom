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

/** Words in source order, so an edge finds its neighbours by binary search. */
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
  words: readonly TranscriptWord[] | undefined,
) {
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
  const source = sourceSeconds(sourceAt(line, at));
  const far = sourceSeconds(sourceAt(line, edge === "out" ? start : end));
  const level =
    "levels" in sound
      ? {
          levelDb: sound.levels.peak(
            source,
            sourceSeconds(sourceAt(line, inner)),
          ),
        }
      : { levelDb: null, peaks: sound.missing };
  const side = { clipId: clip.id, src: clip.src, ...level };
  if (!words) return { ...side, word: null, gapMs: null };
  const next = firstAtOrAfter(words, source);
  const previous = words[next - 1];
  if (previous && previous.end > source + NEAR) {
    const lostMs = ms(
      edge === "out" ? previous.end - source : source - previous.start,
    );
    return {
      ...side,
      word: lostMs ? { id: previous.id, text: previous.text, lostMs } : null,
      gapMs: 0,
    };
  }
  const edgeSeconds = secondsOf(at);
  const neighbour =
    edge === "out"
      ? previous && previous.end > far && previous.end <= source + NEAR
        ? secondsAtSource(line, previous.end)
        : null
      : words[next] && words[next]!.start < far
        ? secondsAtSource(line, words[next]!.start)
        : null;
  return {
    ...side,
    word: null,
    gapMs:
      neighbour === null
        ? null
        : Math.max(0, ms(Math.abs(edgeSeconds - neighbour))),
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
  const wordsOf = new Map(
    transcripts
      .filter((transcript) => transcript.sourceFile === composition)
      .map((transcript) => [transcript.mediaPath, transcript.words]),
  );
  const untranscribed = new Set<string>();
  const side = (clip: Clip, edge: "out" | "in") => {
    const path = localMediaPath(composition, clip.src!);
    const words = path === null ? undefined : wordsOf.get(path);
    if (!words) untranscribed.add(clip.src!);
    return measureSide(
      clip,
      edge,
      fps,
      sounds.get(path ?? "") ?? { missing: "not a project file" },
      words,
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
    const first = clips[0]!;
    if (first.start > 0)
      joins.push({
        frame: first.start,
        track,
        gapFrames: first.start,
        out: null,
        in: side(first, "in"),
      });
    for (const [index, before] of clips.entries()) {
      const after = clips[index + 1];
      const end = before.start + before.duration;
      if (!after) {
        if (end < timeline.duration)
          joins.push({
            frame: end,
            track,
            gapFrames: timeline.duration - end,
            out: side(before, "out"),
            in: null,
          });
        continue;
      }
      if (after.start < end) continue;
      if (after.start === end && playsOn(before, after, fps)) {
        seamless.push(end);
        continue;
      }
      joins.push({
        frame: end,
        track,
        gapFrames: after.start - end,
        out: side(before, "out"),
        in: side(after, "in"),
      });
    }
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
