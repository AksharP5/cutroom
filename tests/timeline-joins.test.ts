import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { createMcpHttpHandler } from "../src/server/mcp/server";
import { createMediaService } from "../src/server/media/service";
import { createJoinRoutes } from "../src/server/timeline/joins";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { createTranscriptService } from "../src/server/transcript/service";
import { projectFixture } from "./project-fixture";

const ready = Bun.which("ffmpeg") && Bun.which("ffprobe");

/** Ten 300 ms tone bursts, one a word, 200 ms apart from 0.5 s: word k plays 0.5k + 0.5 to 0.5k + 0.8. */
const words = Array.from({ length: 10 }, (_, index) => ({
  id: `w${index}`,
  text: `word${index}`,
  start: index / 2 + 0.5,
  end: index / 2 + 0.8,
}));
const bursts = words
  .map(({ start, end }) => `between(t,${start},${end - 1 / 48000})`)
  .join("+");

const clip = (
  id: string,
  start: number,
  duration: number,
  mediaStart: number,
) =>
  `<audio id="${id}" class="clip" src="talk.wav" data-start="${start}" data-duration="${duration}" data-media-start="${mediaStart}" data-track-index="0"></audio>`;
const composition = (seconds: number, clips: string[]) =>
  `<main data-composition-id="main" data-fps="30" data-duration="${seconds}">${clips.join("")}</main>`;

const Side = z.object({
  clipId: z.string(),
  levelDb: z.number().nullable(),
  peaks: z.string().optional(),
  word: z.object({ id: z.string(), lostMs: z.number() }).nullable(),
  gapMs: z.number().nullable(),
});
const Joins = z.object({
  summary: z.object({
    joins: z.number(),
    flagged: z.number(),
    throughWord: z.number(),
    loud: z.number(),
    unmeasured: z.number(),
    seamless: z.number(),
  }),
  pages: z.number(),
  joins: z.array(
    z.object({
      frame: z.number(),
      timecode: z.string(),
      gapFrames: z.number().optional(),
      out: Side.nullable(),
      in: Side.nullable(),
      silenceMs: z.number().nullable(),
      flags: z.array(z.enum(["word", "loud"])),
    }),
  ),
});

test.skipIf(!ready)(
  "timeline_joins hears where cuts pass through words and where they land on sound",
  async () => {
    const fixture = await projectFixture();
    const media = createMediaService();
    const timeline = createTimelineRoutes(fixture.store, fixture.review);
    fixture.app
      .route("/api/cutroom", timeline)
      .route(
        "/api/cutroom",
        createJoinRoutes(fixture.store, media, timeline.timelineSnapshot),
      );
    const project = await fixture.store.create({ name: "Bursts" });
    await Bun.$`ffmpeg -v error -nostdin -f lavfi -i ${`aevalsrc='if(${bursts},0.5*sin(2*PI*440*t),0)':s=48000:d=6`} -c:a pcm_s16le ${join(project.path, "talk.wav")}`;
    await writeFile(
      join(project.path, "index.html"),
      composition(4, [
        // A razor point at 0.5 s: the source plays straight on.
        clip("a1", 0, 0.5, 0),
        clip("a2", 0.5, 0.5, 0.5),
        // Ends at source 1.0, 200 ms after w0; b starts 30 ms into w3.
        clip("b", 1, 0.5, 2.03),
        // b ends 30 ms into w4, 270 ms before its end; c starts 100 ms before w7.
        clip("c", 1.5, 0.5, 3.9),
        // c ends 100 ms after w7, then half a second of nothing before d.
        clip("d", 2.5, 1, 0),
      ]),
    );
    const transcripts = createTranscriptService(
      fixture.store,
      fixture.editInWindow,
    );
    const script = (
      sourceFile: string,
      mediaPath = "talk.wav",
      list: typeof words = words,
    ) =>
      transcripts.importTranscript(project, {
        mediaPath,
        sourceFile,
        language: "en",
        words: list,
      });
    await script("index.html");
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: createMcpHttpHandler({
        fetch: (url, init) => fixture.app.request(url, init),
      }),
    });
    const client = new Client({ name: "joins-test", version: "1" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${server.port}/mcp`),
        ),
      );
      const call = async (args: Record<string, unknown>) => {
        const answer = await client.callTool({
          name: "timeline_joins",
          arguments: { projectId: project.id, ...args },
        });
        expect(answer.isError, JSON.stringify(answer.content)).not.toBe(true);
        const { content, structuredContent } = z
          .object({
            content: z.array(z.object({ text: z.string() })),
            structuredContent: z.object({ result: z.unknown() }),
          })
          .parse(answer);
        return {
          ...Joins.parse(structuredContent.result),
          bytes: Buffer.byteLength(content.map(({ text }) => text).join("")),
        };
      };
      const { tools } = await client.listTools();
      expect(
        tools.find(({ name }) => name === "timeline_joins")?.annotations
          ?.readOnlyHint,
      ).toBe(true);

      // The first ask starts the peaks and answers at once without levels.
      const first = await call({ all: true });
      expect(first.summary.unmeasured).toBe(first.summary.joins);
      expect(first.joins[0]!.in).toMatchObject({
        levelDb: null,
        peaks: "peaks building",
        word: { id: "w3", lostMs: 30 },
      });

      let measured = first;
      for (let tries = 0; measured.summary.unmeasured && tries < 200; tries++) {
        await Bun.sleep(50);
        measured = await call({ all: true });
      }
      expect(measured.summary).toEqual({
        joins: 4,
        flagged: 2,
        throughWord: 2,
        loud: 2,
        unmeasured: 0,
        seamless: 1,
      });
      const [cut, through, gap, end] = measured.joins;
      const bucket = 2;
      const silent = -90.3;
      expect(cut).toMatchObject({
        frame: 30,
        timecode: "00:00:01:00",
        flags: ["word", "loud"],
      });
      expect(cut!.out).toMatchObject({
        clipId: "a2",
        levelDb: silent,
        word: null,
        gapMs: 200,
      });
      expect(cut!.in).toMatchObject({
        clipId: "b",
        word: { id: "w3" },
        gapMs: 0,
      });
      expect(Math.abs(cut!.in!.word!.lostMs - 30)).toBeLessThanOrEqual(bucket);
      // A 0.5 sine peaks at -6 dBFS.
      expect(cut!.in!.levelDb).toBeCloseTo(-6, 0);
      expect(cut!.silenceMs).toBe(200);

      expect(through).toMatchObject({ frame: 45, flags: ["word", "loud"] });
      expect(through!.out).toMatchObject({
        clipId: "b",
        word: { id: "w4", lostMs: 270 },
      });
      expect(through!.out!.levelDb).toBeCloseTo(-6, 0);
      expect(through!.in).toMatchObject({
        clipId: "c",
        levelDb: silent,
        word: null,
        gapMs: 100,
      });
      expect(through!.silenceMs).toBe(100);

      expect(gap).toMatchObject({
        frame: 60,
        gapFrames: 15,
        out: { clipId: "c", levelDb: silent, gapMs: 100 },
        in: { clipId: "d", levelDb: silent, gapMs: 500 },
        silenceMs: 1100,
        flags: [],
      });
      expect(end).toMatchObject({
        frame: 105,
        gapFrames: 15,
        out: { clipId: "d", gapMs: 200 },
        in: null,
        silenceMs: 700,
      });

      // By default only the flagged joins are listed, and a range narrows them.
      const flagged = await call({});
      expect(flagged.joins.map(({ frame }) => frame)).toEqual([30, 45]);
      const ranged = await call({ from: 31, to: 61 });
      expect(ranged.summary.joins).toBe(2);
      expect(ranged.joins.map(({ frame }) => frame)).toEqual([45]);

      // A clip under another on its track makes no join; the track's sound stops where the longer one ends.
      await writeFile(
        join(project.path, "overlap.html"),
        composition(4, [
          clip("long", 0, 3, 0),
          clip("under", 0.5, 0.5, 2.03),
          clip("later", 1.5, 0.5, 2.03),
        ]),
      );
      await script("overlap.html");
      const overlap = await call({ composition: "overlap.html", all: true });
      expect(overlap.joins).toMatchObject([
        {
          frame: 90,
          out: { clipId: "long", word: null, gapMs: 200 },
          in: null,
        },
      ]);

      // A word another word overlaps is still found where the edge cuts through it.
      await writeFile(
        join(project.path, "overlapping-words.html"),
        composition(4, [clip("talk", 0, 2.5, 0)]),
      );
      await script("overlapping-words.html", "talk.wav", [
        { id: "long", text: "long", start: 1, end: 3 },
        { id: "short", text: "short", start: 2, end: 2.2 },
      ]);
      const overlapping = await call({
        composition: "overlapping-words.html",
        all: true,
      });
      expect(overlapping.joins[0]!.out).toMatchObject({
        word: { id: "long", lostMs: 500 },
        gapMs: 0,
      });

      // A looped one-second source ending 2.6 s in stops 0.6 s into its third pass, inside w0.
      await Bun.$`ffmpeg -v error -nostdin -i ${join(project.path, "talk.wav")} -t 1 ${join(project.path, "loop.wav")}`;
      await writeFile(
        join(project.path, "loop.html"),
        composition(4, [
          '<audio id="loop" class="clip" src="loop.wav" loop data-start="0" data-duration="2.6" data-media-start="0" data-track-index="0"></audio>',
        ]),
      );
      await script("loop.html", "loop.wav", words.slice(0, 1));
      let looped = await call({ composition: "loop.html", all: true });
      for (let tries = 0; looped.summary.unmeasured && tries < 200; tries++) {
        await Bun.sleep(50);
        looped = await call({ composition: "loop.html", all: true });
      }
      expect(looped.joins[0]!.out).toMatchObject({
        word: { id: "w0", lostMs: 200 },
      });
      expect(looped.joins[0]!.out!.levelDb).toBeCloseTo(-6, 0);

      // Loops measure the pass that plays: a 2x loop's pauses through the wrap, and an edge on a wrap
      // hears the pass it ends, not the next one's loud start.
      await Bun.$`ffmpeg -v error -nostdin -ss 0.5 -i ${join(project.path, "talk.wav")} -t 1 ${join(project.path, "burst-first.wav")}`;
      await writeFile(
        join(project.path, "passes.html"),
        composition(4, [
          '<audio id="fast" class="clip" src="loop.wav" loop data-start="1" data-duration="1.1" data-media-start="0" data-playback-rate="2" data-track-index="0"></audio>',
          '<audio id="wrap" class="clip" src="burst-first.wav" loop data-start="1" data-duration="2" data-media-start="0" data-track-index="1"></audio>',
        ]),
      );
      await script("passes.html", "loop.wav", words.slice(0, 1));
      await script("passes.html", "burst-first.wav", [
        { id: "u0", text: "first", start: 0, end: 0.3 },
      ]);
      let passes = await call({ composition: "passes.html", all: true });
      for (let tries = 0; passes.summary.unmeasured && tries < 200; tries++) {
        await Bun.sleep(50);
        passes = await call({ composition: "passes.html", all: true });
      }
      // Source 0 to 0.5 at 2x before w0, and from w0's end in the second pass to source 0.2 in the third.
      expect(passes.joins).toMatchObject([
        { frame: 30, in: { clipId: "fast", word: null, gapMs: 250 } },
        { frame: 30, in: { clipId: "wrap", word: null, gapMs: 0 } },
        { frame: 63, out: { clipId: "fast", word: null, gapMs: 200 } },
        {
          frame: 90,
          out: { clipId: "wrap", levelDb: -90.3, word: null, gapMs: 700 },
        },
      ]);

      // Two passes of a 0.2 s loop end on a wrap that floating-point seconds put just past it.
      await Bun.$`ffmpeg -v error -nostdin -f lavfi -i ${"aevalsrc='if(between(t,0.05,0.15),0.5*sin(2*PI*440*t),0)':s=48000:d=0.3"} -c:a pcm_s16le ${join(project.path, "short.wav")}`;
      await writeFile(
        join(project.path, "short.html"),
        composition(4, [
          '<audio id="short" class="clip" src="short.wav" loop data-start="1" data-duration="0.4" data-media-start="0.1" data-track-index="0"></audio>',
        ]),
      );
      await script("short.html", "short.wav", [
        { id: "s0", text: "short", start: 0.05, end: 0.15 },
      ]);
      let short = await call({ composition: "short.html", all: true });
      for (let tries = 0; short.summary.unmeasured && tries < 200; tries++) {
        await Bun.sleep(50);
        short = await call({ composition: "short.html", all: true });
      }
      expect(short.joins[1]).toMatchObject({
        frame: 42,
        out: { clipId: "short", levelDb: -90.3, word: null, gapMs: 150 },
      });

      // A thousand cuts, every one through a word, answer with a page, not the lot.
      await writeFile(
        join(project.path, "long.html"),
        composition(
          100.1,
          Array.from({ length: 1001 }, (_, index) =>
            clip(`p${index}`, index / 10, 0.1, index % 2 ? 2.03 : 0.53),
          ),
        ),
      );
      await script("long.html");
      const long = await call({ composition: "long.html" });
      expect(long.summary.joins).toBe(1000);
      expect(long.summary.throughWord).toBe(1000);
      expect(long.joins).toHaveLength(100);
      expect(long.pages).toBe(10);
      expect(long.bytes).toBeLessThan(80 * 1024);
    } finally {
      await client.close();
      await server.stop(true);
      await media.dispose();
      await fixture.close();
    }
  },
  60_000,
);
