import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { createMcpHttpHandler } from "../src/server/mcp/server";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { createCaptionRoutes } from "../src/server/captions/routes";
import { createTranscriptService } from "../src/server/transcript/service";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { CaptionsViewSchema } from "../src/shared/captions";
import { projectFixture } from "./project-fixture";

/** Ten minutes of talk: 300 two-second cues of eight words, 2,400 words in all. */
const srt = Array.from({ length: 300 }, (_, index) => {
  const clock = (seconds: number) =>
    `00:${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")},000`;
  return `${index + 1}\n${clock(index * 2)} --> ${clock(index * 2 + 2)}\nso this is what we keep saying here\n`;
}).join("\n");

test("a long transcript reads as lines, a stretch of it as words, and edits answer with counts", async () => {
  const fixture = await projectFixture();
  const timeline = createTimelineRoutes(fixture.store, fixture.review);
  fixture.app
    .route("/api/cutroom", timeline)
    .route(
      "/api/cutroom",
      createCaptionRoutes(
        fixture.store,
        fixture.review,
        createTranscriptService(fixture.store, fixture.editInWindow),
        timeline.editInWindow,
      ),
    );
  const project = await fixture.store.create({ name: "Long talk" });
  await writeFile(
    join(project.path, "index.html"),
    `<main data-composition-id="main" data-fps="30" data-duration="600"><video id="talk" class="clip" src="talk.mp4" data-start="0" data-duration="600" data-media-start="0" data-track-index="0"></video></main>`,
  );
  await writeFile(join(project.path, "talk.mp4"), "media");
  let localBytes = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: createMcpHttpHandler({
      fetch: async (url, init) => {
        const response = await fixture.app.request(url, init);
        localBytes += (await response.clone().arrayBuffer()).byteLength;
        return response;
      },
    }),
  });
  const client = new Client({ name: "transcript-test", version: "1" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${server.port}/mcp`),
      ),
    );
    /** The tool's result and the size of the text an agent reads. */
    const call = async (name: string, args: Record<string, unknown>) => {
      localBytes = 0;
      const answer = await client.callTool({
        name,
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
        result: structuredContent.result,
        bytes: Buffer.byteLength(content.map(({ text }) => text).join("")),
      };
    };
    const counts = z.object({
      id: z.string(),
      wordsVersion: z.string(),
      wordCount: z.number(),
      cutCount: z.number(),
      duration: z.number(),
    });
    // The import answers with the transcript's counts, not its 2,400 words.
    const imported = await call("subtitles_import", {
      mediaPath: "talk.mp4",
      format: "srt",
      text: srt,
    });
    const transcript = counts.parse(imported.result);
    expect(imported.result).toMatchObject({
      next: expect.stringContaining("transcript_edit"),
    });
    expect(transcript).toMatchObject({ wordCount: 2400, cutCount: 0 });
    expect(imported.bytes).toBeLessThan(1024);
    expect(localBytes).toBeLessThan(1024);

    const Lines = z.object({
      detail: z.literal("lines"),
      transcripts: z.array(counts.extend({ lines: z.array(z.string()) })),
    });
    const Words = z.object({
      detail: z.literal("words"),
      transcripts: z.array(
        counts.extend({
          revision: z.string(),
          words: z.array(z.object({ id: z.string(), cut: z.boolean() })),
        }),
      ),
    });
    // Unfiltered, the words would pass 64 KB, so the read gives one line per cue.
    const whole = await call("transcripts_list", {});
    const [read] = Lines.parse(whole.result).transcripts;
    expect(read!.lines).toHaveLength(300);
    expect(read!.lines[5]).toBe(
      "10.00-12.00 cue-6-1..cue-6-8 so this is what we keep saying here",
    );
    expect(whole.bytes).toBeLessThan(64 * 1024);

    // Reading two cues should not send a whole interview to the local agent bridge.
    const stretch = await call("transcripts_list", {
      transcriptId: transcript.id,
      from: 10,
      to: 14,
    });
    expect(localBytes).toBeLessThan(8 * 1024);
    const [words] = Words.parse(stretch.result).transcripts;
    expect(words!.words.map(({ id }) => id)).toEqual(
      ["6", "7"].flatMap((cue) =>
        Array.from({ length: 8 }, (_, index) => `cue-${cue}-${index + 1}`),
      ),
    );

    // Both cues say the same, so the first is named as the one to cut. A long read names only some.
    expect(stretch.result).toMatchObject({
      transcripts: [
        {
          repeats: [
            {
              at: 10,
              text: "so this is what we keep saying here",
              wordIds: words!.words.slice(0, 8).map(({ id }) => id),
            },
          ],
        },
      ],
    });
    expect(whole.result).toMatchObject({
      transcripts: [{ repeats: { length: 50 }, repeatCount: 299 }],
    });

    // A cut answers with the counts and the timeline revision, not the transcript.
    const cut = await call("transcript_edit", {
      transcriptId: transcript.id,
      expectedWordsVersion: words!.wordsVersion,
      expectedRevision: words!.revision,
      action: "cut",
      wordIds: ["cue-6-2", "cue-6-3"],
    });
    const after = counts
      .extend({
        revision: z.string(),
        removed: z.array(
          z.object({ start: z.number(), end: z.number(), also: z.boolean() }),
        ),
      })
      .parse(cut.result);
    expect(after.cutCount).toBe(2);
    expect(after.wordsVersion).toBe(transcript.wordsVersion);
    // The one stretch it took, where the timeline played it.
    expect(after.removed).toHaveLength(1);
    expect(after.removed[0]!.also).toBe(false);
    expect(after.removed[0]!.start).toBeGreaterThan(10);
    expect(after.duration).toBeLessThan(600);
    expect(cut.bytes).toBeLessThan(1024);
    expect(localBytes).toBeLessThan(1024);
    const { revision } = z
      .object({ revision: z.string() })
      .parse((await call("timeline_read", {})).result);
    expect(after.revision).toBe(revision);

    // Its cue's line marks the cut words.
    const marked = await call("transcripts_list", {
      from: 10,
      to: 12,
      detail: "lines",
    });
    expect(Lines.parse(marked.result).transcripts[0]!.lines[0]).toMatch(
      /^10\.00-\d+\.\d\d cue-6-1\.\.cue-6-8 so \[this is\] what we keep saying here$/,
    );

    // Its captions answer the same way: settings for the whole, lines for a stretch.
    const generated = await call("captions_edit", {
      edit: { action: "generate", transcriptId: transcript.id },
    });
    expect(generated.bytes).toBeLessThan(2048);
    const captions = await call("captions_list", {});
    expect(captions.bytes).toBeLessThan(2048);
    expect(captions.result).toMatchObject({
      captions: [
        {
          layout: { hold: false, wordsPerLine: null },
          lineCount: 300,
          linesLeftOut: expect.stringContaining("from and to"),
        },
      ],
    });
    const lines = async () =>
      z.object({ captions: z.array(CaptionsViewSchema) }).parse(
        (
          await call("captions_list", {
            transcriptId: transcript.id,
            from: 100,
            to: 101,
          })
        ).result,
      ).captions[0]!;
    const stretchOf = await lines();
    expect(stretchOf.layout.lines).toHaveLength(1);
    const [line] = stretchOf.layout.lines;
    // Sending back only that line, split, leaves the other 299 alone.
    const split = await call("captions_edit", {
      edit: {
        action: "layout",
        transcriptId: transcript.id,
        lines: [line!.slice(0, 4), line!.slice(4)],
      },
    });
    expect(split.result).toMatchObject({ lineCount: 301, stale: false });
    expect((await lines()).cues[0]?.text).toBe("so this is what");
  } finally {
    await client.close();
    server.stop(true);
    await fixture.close();
  }
});

test("an agent's cut marks carry the frames and script words each cut took, as the editor reads them", async () => {
  const fixture = await projectFixture();
  const timeline = createTimelineRoutes(fixture.store, fixture.review);
  const transcripts = createTranscriptService(
    fixture.store,
    fixture.editInWindow,
  );
  fixture.app
    .route("/api/cutroom", timeline)
    .route(
      "/api/cutroom",
      createCaptionRoutes(
        fixture.store,
        fixture.review,
        transcripts,
        timeline.editInWindow,
      ),
    );
  const project = await fixture.store.create({ name: "Cut marks" });
  await writeFile(
    join(project.path, "index.html"),
    `<main data-composition-id="main" data-fps="30" data-duration="30"><video id="talk" class="clip" src="talk.mp4" data-start="0" data-duration="30" data-media-start="0" data-track-index="0"></video></main>`,
  );
  await writeFile(join(project.path, "talk.mp4"), "media");
  // One word a second, each 0.9 s long: word N plays from frame 30N to 30N + 27.
  const transcript = await transcripts.importTranscript(project, {
    sourceFile: "index.html",
    mediaPath: "talk.mp4",
    language: "en",
    words: Array.from({ length: 30 }, (_, index) => ({
      id: `w${index}`,
      text: index === 3 ? "um," : `word${index}`,
      start: index,
      end: index + 0.9,
    })),
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: createMcpHttpHandler({
      fetch: (url, init) => fixture.app.request(url, init),
    }),
  });
  const client = new Client({ name: "cut-marks-test", version: "1" });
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
    const read = async () =>
      TimelineViewSchema.parse(await call("timeline_read", {}));
    const listWords = async () => {
      const listed = z
        .object({
          transcripts: z.array(
            z.object({
              words: z.array(
                z.object({
                  id: z.string(),
                  text: z.string(),
                  cut: z.boolean(),
                  timelineStart: z.number().nullable(),
                }),
              ),
            }),
          ),
        })
        .parse(
          await call("transcripts_list", {
            transcriptId: transcript.id,
            detail: "words",
          }),
        );
      return listed.transcripts[0]!.words;
    };

    const beforeMarkers = (await read()).revision;
    await call("timeline_edit", {
      expectedRevision: beforeMarkers,
      commands: [
        { type: "setMarker", frame: 105, name: "Inside word 3" },
        { type: "setMarker", frame: 870, name: "Closing" },
      ],
    });
    // Markers change what a cut moves without touching the HTML or the transcript.
    const stale = await client.callTool({
      name: "transcript_edit",
      arguments: {
        projectId: project.id,
        transcriptId: transcript.id,
        action: "cut",
        expectedRevision: beforeMarkers,
        wordIds: ["w3"],
      },
    });
    expect(stale.isError).toBe(true);
    expect(JSON.stringify(stale.content)).toContain("The composition changed.");
    await call("review_add", { time: 3.5, body: "Check word 3" });
    await call("review_add", { time: 29, body: "Check the closing shot" });
    await call("transcript_edit", {
      transcriptId: transcript.id,
      action: "cut",
      wordIds: ["w3", "w4", "w10"],
    });
    const cut = await read();
    const closing = cut.timeline.duration - 30;
    expect(cut.timeline.markers[1]?.frame).toBe(closing);
    expect(await call("review_list", {})).toMatchObject({
      items: [
        {
          time: Number((cut.timeline.markers[0]!.frame / 30).toFixed(6)),
          footageRemoved: true,
          review: { status: "queued" },
        },
        {
          time: Number((closing / 30).toFixed(6)),
          review: { status: "queued" },
        },
      ],
    });
    const reported = (await listWords()).filter(({ cut }) => cut);
    expect(reported.map(({ id }) => id)).toEqual(["w3", "w4", "w10"]);
    // One mark per stretch the cut closed, quoting the words transcript_edit reports as cut.
    expect(cut.agentMarks?.map(({ words }) => words)).toEqual([
      reported
        .slice(0, 2)
        .map(({ text }) => text)
        .join(" "),
      reported[2]!.text,
    ]);
    expect(
      cut.agentMarks?.every(({ label }) => label === "Cut script words"),
    ).toBe(true);
    expect(
      cut.agentMarks?.reduce((sum, { length }) => sum + (length ?? 0), 0),
    ).toBe(900 - cut.timeline.duration);

    await call("transcript_edit", {
      transcriptId: transcript.id,
      action: "restore",
      wordIds: ["w3", "w4", "w10"],
    });
    const restored = await read();
    expect(restored.timeline.markers.map(({ frame }) => frame)).toEqual([
      147, 870,
    ]);
    const notes = await call("review_list", {});
    expect(notes).toMatchObject({
      items: [{ time: 3.5, review: { status: "queued" } }, { time: 29 }],
    });
    expect(notes).not.toHaveProperty("items.0.footageRemoved");

    // A range delete through the timeline says the same of the word it took.
    await call("review_accept_all", {});
    const word = (await listWords()).find(({ id }) => id === "w20")!;
    const at = Math.round(word.timelineStart! * 30);
    await call("timeline_edit", {
      expectedRevision: (await read()).revision,
      label: "Cut a filler",
      commands: [
        {
          type: "removeRanges",
          ranges: [{ from: at, to: at + 27 }],
          ripple: true,
        },
      ],
    });
    expect((await read()).agentMarks).toEqual([
      { frame: at, label: "Cut a filler", length: 27, words: "word20" },
    ]);

    const { file, layout } = CaptionsViewSchema.parse(
      await call("captions_edit", {
        edit: { action: "generate", transcriptId: transcript.id },
      }),
    );
    const ids = layout.lines.flat();
    const appearance = {
      textColor: "#ffeedd",
      highlightColor: "#123abc",
      wordsPerLine: 1,
    };
    await call("captions_edit", {
      edit: { action: "layout", transcriptId: transcript.id, ...appearance },
    });
    expect(await call("captions_list", {})).toMatchObject({
      captions: [{ layout: appearance, stale: false, handEdits: [] }],
    });
    await call("captions_edit", {
      edit: {
        action: "layout",
        transcriptId: transcript.id,
        textColor: null,
        highlightColor: null,
        wordsPerLine: null,
      },
    });
    const chosen = {
      lines: [ids.slice(0, 2), ids.slice(2)],
      bottom: 45,
      fontSize: 54,
      hold: true,
    };
    const revised = CaptionsViewSchema.parse(
      await call("captions_edit", {
        edit: { action: "layout", transcriptId: transcript.id, ...chosen },
      }),
    );
    expect(revised.cues[0]?.text).toBe("word0 word1");
    expect(await call("captions_list", {})).toMatchObject({
      captions: [{ layout: chosen, stale: false }],
    });
    // Captions whose markup someone changed stay, and the agent hears that its cut left them behind.
    const path = join(project.path, file);
    const styled = (await readFile(path, "utf8")).replace(
      'class="caption-stage"',
      'class="caption-stage mine"',
    );
    await writeFile(path, styled);
    const cutAgain = async (wordId: string) =>
      z.object({ notices: z.array(z.string()).optional() }).parse(
        await call("transcript_edit", {
          transcriptId: transcript.id,
          action: "cut",
          wordIds: [wordId],
        }),
      ).notices;
    expect((await cutAgain("w12"))?.join(" ")).toContain(file);
    expect(await cutAgain("w14")).toBeUndefined();
    const edited = await read();
    expect(edited.agentMarks?.find((mark) => mark.words === "word20")).toEqual({
      frame: at - 54,
      label: "Cut a filler",
      length: 27,
      words: "word20",
    });
    expect(await readFile(path, "utf8")).toBe(styled);
  } finally {
    await client.close();
    server.stop(true);
    await fixture.close();
  }
});

test("a WhisperX script and a ripple cut arrive in one undoable edit and never overwrite a script", async () => {
  const fixture = await projectFixture();
  fixture.app.route(
    "/api/cutroom",
    createTimelineRoutes(fixture.store, fixture.review),
  );
  const project = await fixture.store.create({ name: "WhisperX" });
  const index = join(project.path, "index.html");
  const html =
    '<main data-composition-id="main" data-duration="6" data-fps="60"><video id="screen" src="screen.mp4" muted data-start="0" data-duration="6" data-link="pair" data-track-index="0"></video><audio id="mic" src="mic.wav" data-start="0" data-duration="6" data-link="pair" data-track-index="1" data-media-start="10"></audio></main>';
  await writeFile(index, html);
  for (const name of ["screen.mp4", "mic.wav"])
    await writeFile(join(project.path, name), "media");
  const tokens = [
    { word: " First", start: 10.123, end: 10.5 },
    { word: "missing" },
    { word: "omit", start: 12.25, end: 12.9 },
    { word: "last", start: 14.5, end: 14.7 },
  ];
  await writeFile(
    join(project.path, "words.json"),
    JSON.stringify({
      word_segments: tokens,
      segments: [{ words: tokens }],
      language: "fr",
    }),
  );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: createMcpHttpHandler({
      fetch: (url, init) => fixture.app.request(url, init),
    }),
  });
  const client = new Client({ name: "script", version: "1" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", server.url)),
    );
    const call = async (name: string, args: Record<string, unknown>) =>
      z
        .object({
          isError: z.boolean().optional(),
          content: z.unknown(),
          structuredContent: z.object({ result: z.unknown() }).optional(),
        })
        .parse(
          await client.callTool({
            name,
            arguments: { projectId: project.id, ...args },
          }),
        );
    const read = async () =>
      TimelineViewSchema.parse(
        (await call("timeline_read", {})).structuredContent?.result,
      );
    const mediaPath = "mic.wav";
    const transcript = { mediaPath, file: "words.json" };
    const invalid = await call("transcript_import", {
      mediaPath,
      file: "../words.json",
    });
    expect(invalid.isError).toBe(true);
    expect(JSON.stringify(invalid.content)).toContain("outside the project");
    const edit = async () =>
      call("timeline_edit", {
        expectedRevision: (await read()).revision,
        transcript,
        commands: [
          {
            type: "removeRanges",
            ranges: [{ from: 120, to: 240 }],
            ripple: true,
          },
        ],
      });
    const first = await edit();
    expect(first.isError, JSON.stringify(first.content)).not.toBe(true);
    expect(
      (await call("transcripts_list", { detail: "words" })).structuredContent
        ?.result,
    ).toMatchObject({
      transcripts: [
        {
          mediaPath,
          words: [
            { text: "First", start: 10.123, cut: false },
            { text: "omit", start: 12.25, cut: true },
            { text: "last", start: 14.5, timelineStart: 2.5 },
          ],
        },
      ],
    });
    expect((await read()).agentMarks?.[0]?.words).toBe("omit");
    const saved = await readFile(index, "utf8");
    expect(saved).not.toBe(html);
    const repeated = await edit();
    expect(repeated.isError).toBe(true);
    expect(JSON.stringify(repeated.content)).toContain("already has a script");
    expect(await readFile(index, "utf8")).toBe(saved);
    const undo = await call("history_undo", {});
    expect(undo.isError).not.toBe(true);
    expect(await readFile(index, "utf8")).toBe(html);
    expect((await fixture.store.document(project)).transcripts).toEqual([]);

    const imported = await call("transcript_import", {
      mediaPath,
      whisperX: { segments: [{ words: tokens }] },
    });
    expect(imported.structuredContent?.result).toMatchObject({
      wordCount: 3,
      skippedWords: 1,
    });
    const compact = { mediaPath, words: [{ w: "second", s: 12, e: 13 }] };
    expect((await call("transcript_import", compact)).isError).toBe(true);
    expect(
      (await call("transcript_import", { ...compact, replace: true }))
        .structuredContent?.result,
    ).toMatchObject({ wordCount: 1, replaced: true });
    expect(
      (await fixture.store.document(project)).transcripts[0]?.words,
    ).toEqual([{ id: "word-1", text: "second", start: 12, end: 13 }]);
  } finally {
    await client.close();
    server.stop(true);
    await fixture.close();
  }
});
