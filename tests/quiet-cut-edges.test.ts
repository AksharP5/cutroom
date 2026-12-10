import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { createMediaService } from "../src/server/media/service";
import { createJoinRoutes } from "../src/server/timeline/joins";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { createTranscriptService } from "../src/server/transcript/service";
import { projectFixture } from "./project-fixture";

const ready = Bun.which("ffmpeg") && Bun.which("ffprobe");

/** Ten 300 ms tone bursts 200 ms apart from 0.5 s; burst k sounds from 0.5k + 0.5 to 0.5k + 0.8. */
const bursts = Array.from({ length: 10 }, (_, index) => index / 2 + 0.5);
/** The transcriber's times, each word up to 80 ms early or late against its burst. */
const offsets = [
  0.08, -0.08, 0.06, -0.06, 0.04, -0.04, 0.08, -0.08, 0.02, -0.02,
];
const words = bursts.map((start, index) => ({
  id: `w${index}`,
  text: `word${index}`,
  start: start + offsets[index]!,
  end: start + 0.3 + offsets[index]!,
}));

const Joins = z.object({
  summary: z.object({
    joins: z.number(),
    throughWord: z.number(),
    loud: z.number(),
    unmeasured: z.number(),
  }),
});

test.skipIf(!ready)(
  "a Script cut of words timed up to 80 ms off its bursts lands every edge in silence",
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
    const project = await fixture.store.create({ name: "Quiet edges" });
    const condition = bursts
      .map((start) => `between(t,${start},${start + 0.3 - 1 / 48000})`)
      .join("+");
    await Bun.$`ffmpeg -v error -nostdin -f lavfi -i ${`aevalsrc='if(${condition},0.5*sin(2*PI*440*t),0)':s=48000:d=6`} -c:a pcm_s16le ${join(project.path, "talk.wav")}`;
    const html = `<main data-composition-id="main" data-fps="30" data-duration="6"><audio id="talk" class="clip" src="talk.wav" data-start="0" data-duration="6" data-media-start="0" data-track-index="0"></audio></main>`;
    const joins = async () =>
      Joins.parse(
        await (
          await fixture.request(
            `/projects/${project.id}/timeline/joins?all=true`,
          )
        ).json(),
      ).summary;
    const cutEveryOther = async (quiet: boolean) => {
      await writeFile(join(project.path, "index.html"), html);
      const transcripts = createTranscriptService(
        fixture.store,
        fixture.editInWindow,
        quiet ? { media } : {},
      );
      const transcript = await transcripts.importTranscript(project, {
        mediaPath: "talk.wav",
        sourceFile: "index.html",
        language: "en",
        words,
      });
      const cut = await transcripts.cutWords(project, transcript.id, {
        action: "cut",
        wordIds: words.filter((_, index) => index % 2).map(({ id }) => id),
      });
      // Every word is cut or kept as its own times have it, wherever the edges went.
      expect(
        cut.value.words.filter((word) => word.cut).map(({ id }) => id),
      ).toEqual(["w1", "w3", "w5", "w7", "w9"]);
      return joins();
    };
    try {
      // Peaks are made before the cut: a cut never waits for them.
      for (let tries = 0; tries < 200; tries++) {
        if ((await media.request(project, "talk.wav", "peaks")).artifact) break;
        await Bun.sleep(50);
      }
      const timed = await cutEveryOther(false);
      const quiet = await cutEveryOther(true);
      // Cut at the transcriber's times, an edge lands in a burst at every join; moved to quiet, none does.
      expect(timed).toMatchObject({ joins: 5, loud: 5 });
      expect(quiet).toMatchObject({ joins: 5, loud: 0 });

      // Moving w1's end into quiet would take frames 38 and 39 with it, where another track plays
      // w4, a kept word heard nowhere else. That cut keeps its word times.
      await writeFile(
        join(project.path, "index.html"),
        `<main data-composition-id="main" data-fps="30" data-duration="6"><audio id="talk" class="clip" src="talk.wav" data-start="0" data-duration="2" data-media-start="0" data-track-index="0"></audio><audio id="aside" class="clip" src="talk.wav" data-start="${38 / 30}" data-duration="${2 / 30}" data-media-start="${(words[4]!.start + words[4]!.end) / 2 - 1 / 30}" data-track-index="1"></audio></main>`,
      );
      const transcripts = createTranscriptService(
        fixture.store,
        fixture.editInWindow,
        { media },
      );
      const transcript = await transcripts.importTranscript(project, {
        mediaPath: "talk.wav",
        sourceFile: "index.html",
        language: "en",
        words,
      });
      const aside = await transcripts.cutWords(project, transcript.id, {
        action: "cut",
        wordIds: ["w1"],
      });
      const cut = new Map(aside.value.words.map(({ id, cut }) => [id, cut]));
      expect([cut.get("w1"), cut.get("w4")]).toEqual([true, false]);
    } finally {
      await media.dispose();
      await fixture.close();
    }
  },
  60_000,
);
