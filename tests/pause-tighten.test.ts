import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Hono } from "hono";
import { z } from "zod";
import { HttpError } from "../src/shared/errors";
import { createMcpHttpHandler } from "../src/server/mcp/server";
import { createMediaService } from "../src/server/media/service";
import { createProjectRoutes } from "../src/server/projects/routes";
import { createJoinRoutes } from "../src/server/timeline/joins";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { createTranscriptService } from "../src/server/transcript/service";
import { projectFixture } from "./project-fixture";

const ready = Bun.which("ffmpeg") && Bun.which("ffprobe");

/** Where each word's tone sounds, with pauses of 0.2, 0.6, 1.0, 0.3, 0.8 and 1.0 s between. */
const sounds = [
  [0.5, 0.8],
  [1.0, 1.3],
  [1.9, 2.2],
  [3.2, 3.5],
  [3.8, 4.1],
  [4.9, 5.2],
  [6.2, 6.5],
] as const;
/** The transcriber's times: w5 is timed to end 120 ms before its sound does. */
const words = sounds.map(([start, end], index) => ({
  id: `w${index}`,
  text: `word${index}`,
  start,
  end: index === 5 ? end - 0.12 : end,
}));
const html = `<main data-composition-id="main" data-fps="30" data-duration="7"><audio id="talk" class="clip" src="talk.wav" data-start="0" data-duration="7" data-media-start="0" data-track-index="0"></audio></main>`;

const Tightened = z.object({
  tightened: z.number(),
  removedSeconds: z.number(),
});
const Joins = z.object({
  summary: z.object({
    joins: z.number(),
    loud: z.number(),
    unmeasured: z.number(),
  }),
  joins: z.array(z.object({ silenceMs: z.number().nullable() })),
});

test.skipIf(!ready)(
  "transcript_edit tighten shortens every pause to leave in one undo step, off sound, and again changes nothing",
  async () => {
    const fixture = await projectFixture();
    const media = createMediaService();
    const timeline = createTimelineRoutes(fixture.store, fixture.review);
    const transcripts = createTranscriptService(
      fixture.store,
      timeline.editInWindow,
      { media },
    );
    const app = new Hono()
      .route(
        "/api/cutroom",
        createProjectRoutes(fixture.store, fixture.review, transcripts),
      )
      .route("/api/cutroom", timeline)
      .route(
        "/api/cutroom",
        createJoinRoutes(fixture.store, media, timeline.timelineSnapshot),
      );
    app.onError((error, c) =>
      c.json(
        { error: error.message },
        error instanceof HttpError ? error.status : 500,
      ),
    );
    const project = await fixture.store.create({ name: "Pauses" });
    const condition = sounds
      .map(([start, end]) => `between(t,${start},${end - 1 / 48000})`)
      .join("+");
    await Bun.$`ffmpeg -v error -nostdin -f lavfi -i ${`aevalsrc='if(${condition},0.5*sin(2*PI*440*t),0)':s=48000:d=7`} -c:a pcm_s16le ${join(project.path, "talk.wav")}`;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: createMcpHttpHandler({
        fetch: (url, init) => app.request(url, init),
      }),
    });
    const client = new Client({ name: "tighten-test", version: "1" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${server.port}/mcp`),
        ),
      );
      const call = async (name: string, args: Record<string, unknown>) => {
        const answer = await client.callTool({
          name,
          arguments: { projectId: project.id, ...args },
        });
        expect(answer.isError, JSON.stringify(answer.content)).not.toBe(true);
        return z
          .object({ structuredContent: z.object({ result: z.unknown() }) })
          .parse(answer).structuredContent.result;
      };
      const fresh = async () => {
        await writeFile(join(project.path, "index.html"), html);
        return z.object({ id: z.string() }).parse(
          await transcripts.importTranscript(project, {
            mediaPath: "talk.wav",
            sourceFile: "index.html",
            language: "en",
            words,
          }),
        ).id;
      };
      for (let tries = 0; tries < 200; tries++) {
        if ((await media.request(project, "talk.wav", "peaks")).artifact) break;
        await Bun.sleep(50);
      }

      const transcriptId = await fresh();
      const history = async () =>
        z
          .object({ entries: z.array(z.object({ label: z.string() })) })
          .parse(await call("history_list", {})).entries;
      const before = (await history()).length;
      const tighten = (args: Record<string, unknown> = {}) =>
        call("transcript_edit", {
          transcriptId,
          action: "tighten",
          leave: 0.25,
          ...args,
        }).then((result) => Tightened.parse(result));

      // Five pauses are longer than 0.25 s and a frame; 0.2 s is left alone.
      expect((await tighten()).tightened).toBe(5);
      const entries = await history();
      expect(entries).toHaveLength(before + 1);
      expect(entries.at(-1)!.label).toBe("Tighten 5 pauses to 0.25 s");

      // Every pause keeps 0.25 s within a frame, no word is cut, and w5's early end did not put an
      // edge on its sound: the stretch slid past it.
      const joined = Joins.parse(await call("timeline_joins", { all: true }));
      expect(joined.summary).toMatchObject({
        joins: 5,
        loud: 0,
        unmeasured: 0,
      });
      for (const { silenceMs } of joined.joins) {
        expect(silenceMs!).toBeGreaterThanOrEqual(249);
        expect(silenceMs!).toBeLessThan(250 + 1000 / 30);
      }
      const listed = z
        .object({ transcripts: z.array(z.object({ cutCount: z.number() })) })
        .parse(await call("transcripts_list", {}));
      expect(listed.transcripts[0]!.cutCount).toBe(0);

      // Again, nothing is left to tighten and history is unchanged.
      expect(await tighten()).toEqual({ tightened: 0, removedSeconds: 0 });
      expect(await history()).toHaveLength(before + 1);

      // With words, only the pauses between two of them: w2 left out keeps both its pauses.
      await fresh();
      expect(
        (await tighten({ wordIds: ["w1", "w2", "w3", "w4"] })).tightened,
      ).toBe(3);
      await fresh();
      expect(
        (await tighten({ wordIds: ["w1", "w3", "w4", "w5", "w6"] })).tightened,
      ).toBe(3);
    } finally {
      await client.close();
      await server.stop(true);
      await media.dispose();
      await fixture.close();
    }
  },
  60_000,
);
