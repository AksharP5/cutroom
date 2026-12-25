import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaptionsViewSchema } from "../src/shared/captions";
import {
  TranscriptEditSchema,
  TranscriptListSchema,
  TranscriptSchema,
} from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import type { Clip } from "../src/shared/timeline/schema";
import { createCaptionRoutes } from "../src/server/captions/routes";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { createTranscriptService } from "../src/server/transcript/service";
import { projectFixture } from "./project-fixture";

/**
 * Random takes run through Script the way a person would use it: razors in the take, often several
 * in one pause, a music bed and B-roll before, at or inside the take, manually split captions, and
 * cuts and restores in random order. Every edit must succeed and leave a timeline the editor reads
 * back as the engine wrote it, with no empty clip, linked clips in step, every kept word whole and
 * nothing left of a cut word. Restoring every word gives back the timeline as it was, razors aside.
 *
 * Two kinds of clip are left out of that last check, since a restore can't tell what the cut did
 * from manual edits: a clip with an edge inside a stretch a cut took (its head or
 * tail went with the cut, or was trimmed), and captions once every word was cut (they went with the
 * words, or were deleted). A cut that leaves nothing of the take is undone and the case goes on, since
 * Restore needs a piece of the take to lengthen or copy.
 *
 * SCRIPT_RANDOM_CASES and SCRIPT_RANDOM_SEED run more cases, or one case again. 1,000 seeds pass;
 * the default runs the first 60 and every later seed that once found a bug.
 */
const FPS = 30;
const seeds = process.env.SCRIPT_RANDOM_SEED
  ? Array.from(
      { length: Number(process.env.SCRIPT_RANDOM_CASES ?? 1) },
      (_, at) => Number(process.env.SCRIPT_RANDOM_SEED) + at,
    )
  : [
      ...Array.from(
        { length: Number(process.env.SCRIPT_RANDOM_CASES ?? 60) },
        (_, at) => 1 + at,
      ),
      // Captions longer than the take: the root's tail drifted with each follow.
      743,
    ];

/** mulberry32: small, fast and the same on every machine. */
function generator(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (below: number) => Math.floor(next() * below);
  const pick = <T>(items: readonly T[]) => items[int(items.length)]!;
  return { next, int, pick };
}

const ffmpeg = (...args: string[]) =>
  execFileSync("ffmpeg", ["-v", "error", "-y", ...args]);

/** Whole frames of source a clip plays, as [from, to). */
const sourceFrames = (clip: Clip) => {
  const from = Math.round((clip.mediaStart ?? 0) * FPS);
  return [from, from + clip.duration] as const;
};

/** Pieces of one clip as one: same track and file, meeting, and playing on in their source. */
function normalized(clips: Clip[], leaveOut: ReadonlySet<string>) {
  const merged: Clip[] = [];
  for (const clip of clips
    .filter((clip) => !leaveOut.has(base(clip.id)))
    .toSorted((a, b) => a.track - b.track || a.start - b.start)) {
    const last = merged.at(-1);
    if (
      last &&
      last.track === clip.track &&
      last.src === clip.src &&
      last.start + last.duration === clip.start &&
      (clip.mediaStart === null ||
        sourceFrames(last)[1] === sourceFrames(clip)[0])
    )
      merged[merged.length - 1] = {
        ...last,
        duration: last.duration + clip.duration,
      };
    else merged.push(clip);
  }
  return merged.map((clip) => ({
    track: clip.track,
    src: clip.src,
    start: clip.start,
    duration: clip.duration,
    from: clip.mediaStart === null ? null : sourceFrames(clip)[0],
  }));
}

/** The clip a piece was cut from: ids of pieces add a six-character suffix. */
const base = (id: string) => id.replace(/(-[a-z0-9]{6})+$/, "");

test("Script survives random takes, razors, beds, B-roll, split captions, and cuts and restores in any order", async () => {
  const media = await mkdtemp(join(tmpdir(), "cutroom-script-random-"));
  ffmpeg(
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=160x90:rate=30:duration=20",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=220:duration=20",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-c:a",
    "aac",
    "-shortest",
    join(media, "footage.mp4"),
  );
  ffmpeg(
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=40",
    "-c:a",
    "aac",
    join(media, "bed.m4a"),
  );
  ffmpeg(
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=160x90:rate=30:duration=12",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=330:duration=12",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-c:a",
    "aac",
    "-shortest",
    join(media, "broll.mp4"),
  );
  try {
    for (const seed of seeds) await runCase(seed, media);
  } finally {
    await rm(media, { recursive: true, force: true });
  }
}, 600_000);

async function runCase(seed: number, media: string) {
  const random = generator(seed);
  const log: string[] = [`seed ${seed}`];
  const fixture = await projectFixture();
  const timelineRoutes = createTimelineRoutes(fixture.store, fixture.review);
  fixture.app.route("/api/cutroom", timelineRoutes);
  fixture.app.route(
    "/api/cutroom",
    createCaptionRoutes(
      fixture.store,
      fixture.review,
      createTranscriptService(fixture.store, fixture.editInWindow),
      timelineRoutes.editInWindow,
    ),
  );
  try {
    const project = await fixture.store.create({ name: `Random ${seed}` });
    for (const file of ["footage.mp4", "bed.m4a", "broll.mp4"])
      await copyFile(join(media, file), join(project.path, file));
    const call = async (path: string, method = "GET", body?: unknown) => {
      const response = await fixture.request(
        `/projects/${project.id}${path}`,
        method,
        body,
      );
      const text = await response.text();
      if (!response.ok)
        throw new Error(
          `${method} ${path} ${JSON.stringify(body)} gave ${response.status}: ${text}\n${log.join("\n")}`,
        );
      return JSON.parse(text) as unknown;
    };
    const view = async () =>
      TimelineViewSchema.parse(await call("/timeline")).timeline.clips;

    // Words with pauses of every kind: none, less than a frame, and longer.
    const words: { id: string; text: string; start: number; end: number }[] =
      [];
    let at = random.next() < 0.35 ? 0 : 0.1 + random.next() * 0.4;
    for (let index = 0; index < 6 + random.int(7); index++) {
      const start = Number(at.toFixed(4));
      const end = Number((start + 0.15 + random.next() * 0.7).toFixed(4));
      words.push({ id: `w${index}`, text: `word${index}`, start, end });
      const pause = random.next();
      at =
        end +
        (pause < 0.25
          ? 0
          : pause < 0.4
            ? 0.005 + random.next() * 0.025
            : 0.05 + random.next() * 0.55);
    }
    const takeLength = Math.ceil(
      (words.at(-1)!.end + 0.3 + random.next() * 0.5) * FPS,
    );
    const takeStart = random.pick([0, FPS]);
    const takeEnd = takeStart + takeLength;
    const seconds = (frames: number) => frames / FPS;
    const placedAt = (mode: string) =>
      mode === "before" && takeStart
        ? 0
        : mode === "inside"
          ? takeStart + 1 + random.int(takeLength - 10)
          : takeStart;
    const extra: string[] = [];
    if (random.next() < 0.7) {
      const start = placedAt(random.pick(["before", "at", "inside"]));
      const length = takeEnd - start + random.int(FPS);
      extra.push(
        `<audio id="bed" src="bed.m4a" data-start="${seconds(start)}" data-duration="${seconds(length)}" data-track-index="2" data-media-start="${seconds(random.int(60))}"></audio>`,
      );
    }
    if (random.next() < 0.5) {
      const start = placedAt(random.pick(["before", "at", "inside"]));
      const length = FPS + random.int(3 * FPS);
      const timing = `data-start="${seconds(start)}" data-duration="${seconds(length)}" data-media-start="${seconds(random.int(90))}" data-link="lk-b"`;
      extra.push(
        `<video id="broll" src="broll.mp4" muted ${timing} data-track-index="3"></video><audio id="broll-sound" src="broll.mp4" ${timing} data-track-index="4"></audio>`,
      );
    }
    await writeFile(
      join(project.path, "index.html"),
      `<!doctype html><html><body><main id="main" data-composition-id="main" data-width="1920" data-height="1080" data-fps="30" data-duration="${seconds(takeEnd + FPS)}"><video id="take" src="footage.mp4" muted style="position:absolute;inset:0" data-start="${seconds(takeStart)}" data-duration="${seconds(takeLength)}" data-track-index="0" data-media-start="0" data-link="lk-t"></video><audio id="take-sound" src="footage.mp4" data-start="${seconds(takeStart)}" data-duration="${seconds(takeLength)}" data-track-index="1" data-media-start="0" data-link="lk-t"></audio>${extra.join("")}</main></body></html>`,
    );
    log.push(
      `words ${JSON.stringify(words)}`,
      `take ${takeStart}+${takeLength}`,
      ...extra,
    );
    const transcript = TranscriptSchema.parse(
      await call("/transcripts/import", "POST", {
        mediaPath: "footage.mp4",
        elementId: "take",
        words,
      }),
    );

    const commands = async (list: unknown[]) => {
      const { revision } = TimelineViewSchema.parse(await call("/timeline"));
      await call("/commands", "POST", {
        expectedRevision: revision,
        commands: list,
      });
    };
    // Razors in the take, often in a pause, sometimes two in one.
    const razors: number[] = [];
    for (let count = random.int(5); count > 0; count--) {
      const pause = random.int(words.length - 1);
      const from = Math.ceil(words[pause]!.end * FPS) + takeStart;
      const to = Math.floor(words[pause + 1]!.start * FPS) + takeStart;
      const frame =
        random.next() < 0.6 && to - from >= 2
          ? from + 1 + random.int(to - from - 1)
          : takeStart + 1 + random.int(takeLength - 2);
      razors.push(frame);
    }
    for (const frame of new Set(razors)) {
      const piece = (await view()).find(
        (clip) =>
          clip.track === 0 &&
          clip.start < frame &&
          frame < clip.start + clip.duration,
      );
      if (!piece) continue;
      log.push(`razor ${frame}`);
      await commands([{ type: "split", at: frame, clipIds: [piece.id] }]);
    }
    if (random.next() < 0.6) {
      const { clipId } = CaptionsViewSchema.parse(
        await call("/captions", "POST", {
          action: "generate",
          transcriptId: transcript.id,
        }),
      );
      const captions = (await view()).find(({ id }) => id === clipId)!;
      for (let count = random.int(3); count > 0; count--) {
        const frame = captions.start + 1 + random.int(captions.duration - 2);
        const piece = (await view()).find(
          (clip) =>
            clip.track === captions.track &&
            clip.start < frame &&
            frame < clip.start + clip.duration,
        );
        if (!piece) continue;
        log.push(`captions split ${frame}`);
        await commands([{ type: "split", at: frame, clipIds: [piece.id] }]);
      }
    }

    const original = await view();
    const changed = new Set<string>();
    const edit = async (action: "cut" | "restore", wordIds: string[]) => {
      log.push(`${action} ${wordIds.join(" ")}`);
      const before = await view();
      const reply = TranscriptEditSchema.parse(
        await call(`/transcripts/${transcript.id}/cuts`, "POST", {
          action,
          wordIds,
        }),
      );
      const after = await view();
      const context = log.join("\n");
      // What the engine wrote reads back the same.
      const listed = TranscriptListSchema.parse(
        await call("/transcripts"),
      ).transcripts.find(({ id }) => id === transcript.id)!;
      expect(listed.words, context).toEqual(reply.words);
      for (const clip of after)
        expect(clip.duration, `${clip.id}\n${context}`).toBeGreaterThan(0);
      // Linked clips play in step.
      for (const clip of after.filter(({ link }) => link)) {
        const partners = after.filter(
          (other) => other.link === clip.link && other !== clip,
        );
        for (const other of partners)
          expect(
            [other.start, other.duration, sourceFrames(other)[0]],
            context,
          ).toEqual([clip.start, clip.duration, sourceFrames(clip)[0]]);
      }
      // Every word still playing plays every frame of itself.
      const heard = after
        .filter(({ src, track }) => src === "footage.mp4" && track === 1)
        .map(sourceFrames);
      for (const word of reply.words.filter(({ cut }) => !cut))
        for (
          let frame = Math.round(word.start * FPS);
          frame < Math.round(word.end * FPS);
          frame++
        )
          expect(
            heard.some(([from, to]) => from <= frame && frame < to),
            `${word.id} frame ${frame}\n${context}`,
          ).toBe(true);
      // Nothing of a cut word plays, nor of the pause between two cut words side by side. A frame
      // at either end can be a kept neighbour's.
      const cut = reply.words.flatMap((word, at, all) =>
        word.cut
          ? [{ start: word.start, end: word.end, next: all[at + 1] }]
          : [],
      );
      for (const { start, end, next } of cut) {
        const to = next?.cut ? next.end : end;
        for (
          let frame = Math.round(start * FPS) + 1;
          frame < Math.round(to * FPS) - 1;
          frame++
        )
          expect(
            heard.some(([from, until]) => from <= frame && frame < until),
            `cut frame ${frame}\n${context}`,
          ).toBe(false);
      }
      if (!heard.length) {
        await call("/history/undo", "POST");
        expect(await view(), context).toEqual(before);
        return undefined;
      }
      // A clip with an edge inside a stretch the cut took can't come back as it was.
      for (const { start, end } of reply.removed) {
        const from = Math.round(start * FPS);
        const to = Math.round(end * FPS);
        for (const clip of before)
          if (
            clip.src !== "footage.mp4" &&
            clip.kind !== "composition" &&
            [clip.start, clip.start + clip.duration].some(
              (edge) => from <= edge && edge <= to,
            )
          )
            changed.add(base(clip.id));
      }
      // With every word cut nothing is left to caption, and the cut takes the captions clip with
      // it; a restore can't tell that from a manual deletion.
      if (reply.words.every(({ cut }) => cut))
        for (const clip of before)
          if (clip.kind === "composition") changed.add(base(clip.id));
      return reply;
    };

    let state = words.map(() => false);
    const choose = (wanted: boolean) => {
      const ids = words.filter((_, index) => state[index] === wanted);
      if (!ids.length) return [];
      if (random.next() < 0.5) {
        const from = random.int(ids.length);
        const length = 1 + random.int(Math.min(4, ids.length - from));
        return ids.slice(from, from + length).map(({ id }) => id);
      }
      const some = ids.filter(() => random.next() < 0.35);
      return (some.length ? some : [random.pick(ids)]).map(({ id }) => id);
    };
    for (let step = 3 + random.int(6); step > 0; step--) {
      const cutting = random.next() < 0.6 || state.every((cut) => !cut);
      const ids = choose(!cutting);
      if (!ids.length) continue;
      const reply = await edit(cutting ? "cut" : "restore", ids);
      if (!reply) continue;
      state = words.map(
        ({ id }) => reply.words.find((word) => word.id === id)!.cut,
      );
    }
    while (state.some((cut) => cut)) {
      const cut = words.filter((_, index) => state[index]).map(({ id }) => id);
      const batch = cut
        .map((id) => ({ id, key: random.next() }))
        .toSorted((a, b) => a.key - b.key)
        .slice(0, 1 + random.int(3))
        .map(({ id }) => id);
      const reply = (await edit("restore", batch))!;
      state = words.map(
        ({ id }) => reply.words.find((word) => word.id === id)!.cut,
      );
    }
    expect(normalized(await view(), changed), log.join("\n")).toEqual(
      normalized(original, changed),
    );
  } finally {
    await fixture.close();
  }
}
