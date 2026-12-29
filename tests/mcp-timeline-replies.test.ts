import { expect, test } from "bun:test";
import { parseAutomation } from "@hyperframes/core/audio-automation";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { createMcpHttpHandler } from "../src/server/mcp/server";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { ReviewItemSchema } from "../src/shared/review";
import { MediaListSchema } from "../src/shared/project";
import {
  CommandSchema,
  TimelineViewSchema,
  VolumePointSchema,
} from "../src/shared/timeline/schema";
import { projectFixture } from "./project-fixture";
import { addStarterClips } from "./starter-clips";

async function connect() {
  const fixture = await projectFixture();
  fixture.app.route(
    "/api/cutroom",
    createTimelineRoutes(fixture.store, fixture.review),
  );
  const project = await fixture.store.create({ name: "Replies" });
  await addStarterClips(project);
  const requests: string[] = [];
  let timelineBytes = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: createMcpHttpHandler({
      fetch: async (url, init) => {
        const { pathname } = new URL(url);
        requests.push(`${init?.method ?? "GET"} ${pathname}`);
        const response = await fixture.app.request(url, init);
        if (pathname.endsWith("/timeline"))
          timelineBytes = (await response.clone().arrayBuffer()).byteLength;
        return response;
      },
    }),
  });
  const client = new Client({ name: "reply-test", version: "1" });
  const endpoint = new URL(`http://127.0.0.1:${server.port}/mcp`);
  await client.connect(new StreamableHTTPClientTransport(endpoint));
  const result = async (
    name: string,
    args: Record<string, unknown>,
    caller = client,
  ) => {
    const answer = await caller.callTool({
      name,
      arguments: { projectId: project.id, ...args },
    });
    expect(answer.isError, JSON.stringify(answer.content)).not.toBe(true);
    return z
      .object({ structuredContent: z.object({ result: z.unknown() }) })
      .parse(answer).structuredContent.result;
  };
  const read = async (args: Record<string, unknown> = {}) =>
    TimelineViewSchema.parse(await result("timeline_read", args));
  return {
    client,
    endpoint,
    requests,
    get timelineBytes() {
      return timelineBytes;
    },
    result,
    read,
    project,
    review: fixture.review,
    app: fixture.app,
    request: fixture.request,
    async close() {
      await client.close();
      server.stop(true);
      await fixture.close();
    },
  };
}

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "timeline_edit keeps a long audio file and reports the frame to trim to",
  async () => {
    const mcp = await connect();
    try {
      await Bun.$`ffmpeg -v error -f lavfi -i anullsrc=d=15 ${join(mcp.project.path, "bed.wav")}`;
      const { revision } = await mcp.read();
      const reply = await mcp.result("timeline_edit", {
        expectedRevision: revision,
        commands: [
          { type: "setTrack", kind: "audio", index: 3 },
          {
            type: "insert",
            track: 3,
            at: 0,
            clip: { id: "bed", kind: "audio", src: "bed.wav", duration: 450 },
          },
        ],
      });
      expect(reply).toMatchObject({
        notices: ["Audio runs 0:03 past the picture."],
        audioTail: { clipIds: ["bed"], pictureEnd: 360 },
        changes: { duration: 450 },
      });
    } finally {
      await mcp.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "audio_loudness evens a selection from source levels, limits a short peak and undoes all gains together",
  async () => {
    const mcp = await connect();
    try {
      const path = join(mcp.project.path, "index.html");
      expect(
        Bun.spawnSync([
          "ffmpeg",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "aevalsrc='sin(2*PI*1000*t)*if(lt(t,10),0.5,if(lt(t,11),0.2,if(lt(t,12),0.05,1)))':d=13:s=48000,apad=pad_dur=1",
          join(mcp.project.path, "voice.wav"),
        ]).exitCode,
      ).toBe(0);
      const parts = [
        { id: "lead", at: 0, from: 0, duration: 10 },
        ...Array.from({ length: 16 }, (_, i) => ({
          id: `quiet-${i}`,
          at: 10 + i / 2,
          from: 10,
          duration: 0.5,
        })),
        { id: "soft", at: 18, from: 11, duration: 0.4 },
        { id: "tail", at: 18.4, from: 10, duration: 0.2 },
        { id: "peak", at: 18.6, from: 12, duration: 0.2 },
        { id: "silence", at: 18.8, from: 13, duration: 1 },
      ];
      const source = `<main data-composition-id="main" data-duration="20" data-fps="30">${parts
        .map(
          ({ id, at, from, duration }) =>
            `<audio id="${id}" src="voice.wav" data-start="${at}" data-media-start="${from}" data-duration="${duration}" data-track-index="1" data-volume="0.25"></audio>`,
        )
        .join("")}</main>`;
      await writeFile(path, source);
      const reply = await mcp.result("audio_loudness", {
        mode: "even",
        clipIds: parts.map(({ id }) => id).reverse(),
      });
      const { clips, spread, notice } = z
        .object({
          measured: z.object({
            notice: z.string(),
            clips: z.array(
              z.object({
                clipId: z.string(),
                samplePeak: z.number().nullable(),
                volume: z.number(),
                gainDb: z.number(),
              }),
            ),
            spread: z.object({ before: z.number(), after: z.number() }),
          }),
        })
        .parse(reply).measured;
      const gains = Object.fromEntries(
        clips.map(({ clipId, gainDb }) => [clipId, gainDb]),
      );
      expect(gains.lead).toBeCloseTo(3.02, 1);
      expect(gains["quiet-0"]).toBeCloseTo(7, 1);
      expect(gains.soft).toBeCloseTo(9.02, 1);
      expect(gains.tail).toBe(gains.soft);
      expect(gains).not.toHaveProperty("silence");
      expect(notice).toBe("Left 1 silent clip at its own gain.");
      expect(gains.peak).toBeCloseTo(-2, 2);
      expect(spread.before).toBeCloseTo(3.39, 1);
      expect(spread.after).toBeCloseTo(2.52, 1);
      const saved = (await mcp.read()).timeline.clips;
      expect(saved.find(({ id }) => id === "silence")!.volume).toBe(0.25);
      for (const { id, volume } of saved.filter(({ id }) => id !== "silence")) {
        expect(volume).toBe(clips.find((clip) => clip.clipId === id)!.volume);
        expect(volume).toBeCloseTo(10 ** (gains[id]! / 20), 5);
      }
      await mcp.result("history_undo", {});
      expect(await readFile(path, "utf8")).toBe(source);
    } finally {
      await mcp.close();
    }
  },
);

test("only the current claimant can finish or block a working note, even when clients share a name", async () => {
  const mcp = await connect();
  const other = new Client({ name: "reply-test", version: "1" });
  try {
    await other.connect(new StreamableHTTPClientTransport(mcp.endpoint));
    const { id: noteId } = ReviewItemSchema.parse(
      await mcp.result("review_add", { body: "Check the first cut" }),
    );
    await mcp.result("review_claim", { noteId });
    const complete = {
      name: "review_complete",
      arguments: { projectId: mcp.project.id, noteId, note: "Cut checked" },
    };
    expect((await other.callTool(complete)).isError).toBe(true);
    const question = await other.callTool({
      name: "review_block",
      arguments: { projectId: mcp.project.id, noteId, question: "Which clip?" },
    });
    expect(question.isError).toBe(true);

    // An outside client can still take over a stopped session's claim explicitly.
    await mcp.result("review_release", { noteId }, other);
    await mcp.result("review_claim", { noteId }, other);
    expect((await mcp.client.callTool(complete)).isError).toBe(true);
    expect(
      await mcp.result("review_complete", { noteId, note: "Trimmed" }, other),
    ).toMatchObject({ review: { status: "done", note: "Trimmed" } });
  } finally {
    await other.close();
    await mcp.close();
  }
});

test("accepting a review note leaves another MCP session's edits pending", async () => {
  const mcp = await connect();
  const other = new Client({ name: "reply-test", version: "1" });
  try {
    await other.connect(new StreamableHTTPClientTransport(mcp.endpoint));
    const { id: noteId } = z.object({ id: z.string() }).parse(
      await mcp.result("review_add", {
        body: "Rename the headline",
        time: 0,
      }),
    );
    await mcp.result("review_claim", { noteId });
    for (const [client, clipId] of [
      [mcp.client, "headline"],
      [other, "caption"],
    ] as const) {
      await mcp.result(
        "timeline_edit",
        {
          expectedRevision: (await mcp.read()).revision,
          commands: [{ type: "setClip", clipId, label: "New " + clipId }],
        },
        client,
      );
    }
    expect((await mcp.read()).agentChanges?.sort()).toEqual([
      "caption",
      "headline",
    ]);
    await mcp.result("review_complete", {
      noteId,
      note: "Renamed the headline",
    });
    await mcp.result("review_accept", { noteId });
    expect((await mcp.read()).agentChanges).toEqual(["caption"]);
  } finally {
    await other.close();
    await mcp.close();
  }
});

test("timeline_edit creates a named audio group and reports its routed clips", async () => {
  const mcp = await connect();
  try {
    const path = join(mcp.project.path, "index.html");
    const source = `<main data-composition-id="main" data-duration="4"><audio id="lead" src="voice.wav" data-start="0" data-duration="2" data-track-index="1"></audio><audio id="pickup" src="voice.wav" data-start="2" data-duration="2" data-track-index="2"></audio></main>`;
    await writeFile(path, source);
    const before = await mcp.read();
    const reply = await mcp.result("timeline_edit", {
      expectedRevision: before.revision,
      commands: [
        {
          type: "routeAudioGroup",
          clipIds: ["lead", "pickup"],
          group: { label: "Voices", volume: 0.25 },
        },
      ],
    });
    const id = z
      .object({
        changes: z.object({
          authoredAudioGroups: z.object({
            added: z.tuple([
              z.object({ id: z.string().regex(/^cutroom-bus-/) }),
            ]),
          }),
        }),
      })
      .parse(reply).changes.authoredAudioGroups.added[0].id;
    expect(reply).toMatchObject({
      changes: {
        authoredAudioGroups: {
          added: [{ id, label: "Voices", volume: 0.25 }],
        },
        clips: {
          changed: [
            { id: "lead", authoredAudioGroupId: id },
            { id: "pickup", authoredAudioGroupId: id },
          ],
        },
      },
    });
    expect(
      (await mcp.read()).timeline.clips.map(
        ({ authoredAudioGroupId }) => authoredAudioGroupId,
      ),
    ).toEqual([id, id]);
    await mcp.result("history_undo", {});
    expect(await readFile(path, "utf8")).toBe(source);
  } finally {
    await mcp.close();
  }
});

test("timeline_edit adds a freeze clip with its PNG through the typed MCP command", async () => {
  const mcp = await connect();
  try {
    const video = join(mcp.project.path, "source.mp4");
    const ffmpeg = Bun.spawnSync([
      "ffmpeg",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=96x54:r=30:d=3",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      video,
    ]);
    expect(ffmpeg.stderr.toString()).toBe("");
    expect(ffmpeg.exitCode).toBe(0);
    await writeFile(
      join(mcp.project.path, "index.html"),
      `<main data-composition-id="main" data-width="96" data-height="54" data-fps="30" data-duration="2">
        <video id="picture" src="source.mp4" muted data-start="0" data-duration="2" data-track-index="0" style="object-fit:cover"></video>
        <div class="clip" id="heading" data-start="0" data-duration="2" data-track-index="1">Heading</div>
        <div class="clip" id="locked" data-start="0" data-duration="2" data-track-index="2">Locked</div>
      </main>`,
    );
    await mcp.result("timeline_edit", {
      expectedRevision: (await mcp.read()).revision,
      commands: [
        { type: "setTrack", index: 1, name: "Titles", autoSelect: false },
        { type: "setTrack", index: 2, locked: true },
      ],
    });
    const before = await mcp.read();
    // A new freeze must never inherit an unrelated export PNG from an older project.
    const freezeDir = join(mcp.project.path, "assets/freeze");
    await mkdir(join(freezeDir, "export"), { recursive: true });
    const taken = join(freezeDir, "export/taken.png");
    await writeFile(taken, "existing file");
    const collision = await mcp.client.callTool({
      name: "timeline_edit",
      arguments: {
        projectId: mcp.project.id,
        expectedRevision: before.revision,
        commands: [{ type: "freeze", clipId: "picture", at: 24, id: "taken" }],
      },
    });
    expect(collision.isError).toBe(true);
    expect(JSON.stringify(collision.content)).toContain(
      "already exists at the freeze frame",
    );
    expect(await mcp.read()).toEqual(before);
    expect(await Bun.file(join(freezeDir, "taken.png")).exists()).toBe(false);
    expect(await Bun.file(taken).text()).toBe("existing file");

    const edited = TimelineViewSchema.parse(
      await mcp.result("timeline_edit", {
        expectedRevision: before.revision,
        fullTimeline: true,
        commands: [
          {
            type: "freeze",
            clipId: "picture",
            at: 24,
            id: "still",
            ids: { picture: ["tail"], heading: ["heading-tail"] },
          },
        ],
      }),
    );
    expect(edited.timeline.clips).toMatchObject([
      { id: "picture", start: 0, duration: 24 },
      {
        id: "still",
        start: 24,
        duration: 60,
        kind: "image",
        src: "assets/freeze/still.png",
        style: { objectFit: "cover" },
      },
      { id: "tail", start: 84, duration: 36, mediaStart: 0.8 },
      { id: "heading", start: 0, duration: 24 },
      { id: "heading-tail", start: 84, duration: 36 },
      { id: "locked", start: 0, duration: 60 },
    ]);
    expect(edited.rippleCuts).toEqual([
      { track: 1, name: "Titles", count: 1, framesRemoved: 0 },
    ]);
    expect(
      await Bun.file(
        join(mcp.project.path, "assets/freeze/still.png"),
      ).exists(),
    ).toBe(true);
  } finally {
    await mcp.close();
  }
});

test("timeline_edit holds VFR predecessors and the final picture across a longer audio stream", async () => {
  const mcp = await connect();
  try {
    const project = mcp.project.path;
    const ffmpeg = (...args: string[]) => {
      const child = Bun.spawnSync(["ffmpeg", "-v", "error", ...args]);
      expect(child.stderr.toString()).toBe("");
      expect(child.exitCode).toBe(0);
      return child.stdout;
    };
    const unshifted = join(project, "vfr-0.mp4");
    ffmpeg(
      "-f",
      "lavfi",
      "-i",
      "color=red:s=32x32:r=50:d=0.1",
      "-f",
      "lavfi",
      "-i",
      "sine=d=1",
      "-vf",
      "drawbox=c=blue:t=fill:enable=gte(n\\,3),select=eq(n\\,0)+eq(n\\,3)",
      "-fps_mode",
      "vfr",
      "-c:v",
      "libx264",
      "-g",
      "1",
      "-c:a",
      "aac",
      unshifted,
    );
    const shifted = join(project, "vfr-0.2.mp4");
    // Older MP4 muxers truncate the final frame when the raw input is retimed on encode.
    ffmpeg(
      "-itsoffset",
      "0.2",
      "-i",
      unshifted,
      "-i",
      unshifted,
      "-map",
      "0:v:0",
      "-map",
      "1:a:0",
      "-c",
      "copy",
      shifted,
    );
    const cases = [
      { media: 0, offset: 0.03998, colour: "red" },
      { media: 0.2, offset: 0.23998, colour: "red" },
      { media: 0.2, offset: 0.24, colour: "blue" },
      { media: 0.2, offset: 0.68, colour: "blue" },
    ];
    await writeFile(
      join(project, "index.html"),
      `<main data-composition-id="main" data-width="32" data-height="32" data-fps="50" data-duration="1">
        ${cases
          .map(
            ({ media, offset }, index) =>
              `<video id="v${index}" src="vfr-${media}.mp4" muted data-start="0" data-duration="0.24" data-media-start="${offset}" data-track-index="${index}"></video>`,
          )
          .join("")}
      </main>`,
    );
    const before = await mcp.read();
    await mcp.result("timeline_edit", {
      expectedRevision: before.revision,
      commands: cases.map((_, index) => ({
        type: "freeze",
        clipId: `v${index}`,
        at: 1,
        mode: "replace",
        id: `still${index}`,
      })),
    });
    expect(
      (await mcp.read()).timeline.clips.filter(({ kind }) => kind === "image"),
    ).toHaveLength(cases.length);
    for (const [{ colour }, index] of cases.map(
      (item, index) => [item, index] as const,
    )) {
      const pixel = ffmpeg(
        "-i",
        join(project, `assets/freeze/still${index}.png`),
        "-frames:v",
        "1",
        "-pix_fmt",
        "rgb24",
        "-f",
        "rawvideo",
        "pipe:1",
      );
      // Untagged SD red and blue as displayed by Chromium (see export-colour.test.ts).
      const expected = colour === "red" ? [248, 36, 0] : [26, 34, 254];
      for (const [channel, value] of expected.entries())
        expect(Math.abs(pixel[channel]! - value)).toBeLessThanOrEqual(4);
    }
  } finally {
    await mcp.close();
  }
});

test("a label edit gets its delta without fetching the whole timeline again", async () => {
  const mcp = await connect();
  try {
    const before = await mcp.read();
    const clipId = before.timeline.clips[0]!.id;
    mcp.requests.length = 0;
    const result = await mcp.result("timeline_edit", {
      expectedRevision: before.revision,
      commands: [{ type: "setClip", clipId, label: "Opening" }],
    });
    expect(result).toMatchObject({
      changes: { clips: { changed: [{ id: clipId, label: "Opening" }] } },
    });
    expect(mcp.requests).toEqual([
      expect.stringMatching(/^POST .*\/commands$/),
    ]);
  } finally {
    await mcp.close();
  }
});

test("a cut moves chapters and queued notes without changing the saved request, in one Undo", async () => {
  const mcp = await connect();
  try {
    const edit = async (commands: unknown[]) =>
      mcp.result("timeline_edit", {
        expectedRevision: (await mcp.read()).revision,
        commands,
      });
    await edit([{ type: "setMarker", frame: 105, name: "Later" }]);
    await mcp.result("review_add", { body: "At the join", time: 1.5 });
    await mcp.result("review_add", { body: "After the join", time: 3.5 });
    const read = async () =>
      z
        .object({ items: z.array(ReviewItemSchema) })
        .parse(await mcp.result("review_list", {}))
        .items.map((item) => [
          item.time,
          item.footageRemoved,
          item.review.status,
        ]);
    await edit([{ type: "removeRange", from: 30, to: 60, ripple: true }]);
    expect((await mcp.read()).timeline.markers[0]?.frame).toBe(75);
    expect(await read()).toEqual([
      [1, true, "queued"],
      [2.5, undefined, "queued"],
    ]);
    expect(
      await Bun.file(join(mcp.project.path, "cutroom.json")).json(),
    ).toMatchObject({ annotations: [{ time: 1.5 }, { time: 3.5 }] });
    await mcp.result("history_undo", {});
    expect((await mcp.read()).timeline.markers[0]?.frame).toBe(105);
    expect(await read()).toEqual([
      [1.5, undefined, "queued"],
      [3.5, undefined, "queued"],
    ]);
    await mcp.result("history_redo", {});
    expect(await read()).toEqual([
      [1, true, "queued"],
      [2.5, undefined, "queued"],
    ]);
  } finally {
    await mcp.close();
  }
});

test("an agent closes every gap in one Undo, with chapters, notes and a mark at each join", async () => {
  const mcp = await connect();
  try {
    const card = (id: string, track: number, start: number, seconds: number) =>
      `<div id="${id}" class="clip" data-start="${start}" data-duration="${seconds}" data-track-index="${track}">${id}</div>`;
    await writeFile(
      join(mcp.project.path, "index.html"),
      `<!doctype html><html><body><main data-composition-id="main" data-fps="30" data-duration="16">${[
        card("a", 0, 0, 2),
        card("b", 0, 4, 2),
        card("c", 0, 8, 2),
        card("bridge", 1, 9, 3),
        card("d", 0, 11, 2),
        card("e", 0, 15, 1),
      ].join("")}</main></body></html>`,
    );
    const edit = async (commands: unknown[]) =>
      mcp.result("timeline_edit", {
        expectedRevision: (await mcp.read()).revision,
        commands,
      });
    await edit([{ type: "setMarker", frame: 270, name: "Third shot" }]);
    await mcp.result("review_add", { body: "On the last shot", time: 15.5 });
    const before = await mcp.read();
    expect(await edit([{ type: "closeGaps" }])).toMatchObject({
      notices: [
        "Left 1 gap with clips on V2. Turn off sync lock on a track to close gaps without it.",
      ],
    });
    const after = await mcp.read();
    expect(
      Object.fromEntries(
        after.timeline.clips.map(({ id, start }) => [id, start]),
      ),
    ).toEqual({ a: 0, b: 60, c: 120, bridge: 150, d: 210, e: 270 });
    expect(after.timeline.markers[0]?.frame).toBe(150);
    expect(await mcp.result("review_list", {})).toMatchObject({
      items: [{ time: 9.5 }],
    });
    expect(after.agentMarks?.map(({ frame, label }) => [frame, label])).toEqual(
      [60, 120, 270].map((frame) => [frame, "Closed 3 gaps"]),
    );
    const joined = await mcp.read({ from: 60, to: 120 });
    expect(joined.agentMarks?.map(({ frame }) => frame)).toEqual([60]);
    expect((await mcp.read({ tracks: [0] })).agentMarks).toEqual(
      after.agentMarks,
    );
    await mcp.result("history_undo", {});
    expect((await mcp.read()).timeline).toEqual(before.timeline);
  } finally {
    await mcp.close();
  }
});

test("an edit's timeline and review marks describe the same save when another agent adds a title", async () => {
  const mcp = await connect();
  const titles = new Client({ name: "Titles", version: "1" });
  const release = Promise.withResolvers<void>();
  try {
    await titles.connect(new StreamableHTTPClientTransport(mcp.endpoint));
    const { revision } = await mcp.read();
    const source = z
      .object({ version: z.string(), content: z.string() })
      .parse(await mcp.result("source_read", {}, titles));
    // Hold the project queue until both clients have submitted their edits, in order.
    const first = Promise.withResolvers<void>();
    const { editComposition } = mcp.review;
    let submitted = 0;
    mcp.review.editComposition = (...args) => {
      const pending = editComposition(...args);
      if (++submitted === 1) first.resolve();
      else release.resolve();
      return pending;
    };
    const held = mcp.review.readComposition(
      mcp.project,
      "index.html",
      async () => {
        await release.promise;
        return {};
      },
    );
    const marking = mcp.result("timeline_edit", {
      expectedRevision: revision,
      fullTimeline: true,
      commands: [{ type: "setMarker", frame: 5, name: "Cue" }],
    });
    await first.promise;
    const title =
      '<div id="new-title" class="clip" data-start="1" data-duration="1" data-track-index="3">New title</div>';
    const adding = mcp.result(
      "source_write",
      {
        expectedVersion: source.version,
        content: source.content.replace("</main>", title + "</main>"),
      },
      titles,
    );
    const [reply] = await Promise.all([marking, adding, held]);
    const marker = TimelineViewSchema.parse(reply);
    expect(marker.timeline.clips.map(({ id }) => id)).not.toContain(
      "new-title",
    );
    expect(marker.agentChanges).toEqual([]);
    const latest = await mcp.read();
    expect(latest.revision).not.toBe(marker.revision);
    expect(latest.agentChanges).toEqual(["new-title"]);
  } finally {
    release.resolve();
    await titles.close();
    await mcp.close();
  }
});

test("timeline_edit answers with the next revision and only what changed", async () => {
  const mcp = await connect();
  try {
    const before = await mcp.read();
    const marker = await mcp.result("timeline_edit", {
      expectedRevision: before.revision,
      commands: [{ type: "setMarker", id: "beat", frame: 30, name: "Beat" }],
    });
    // The whole timeline and the edit ledger stay out unless asked for.
    expect(marker).toEqual({
      revision: (await mcp.read()).revision,
      composition: "index.html",
      changes: {
        markers: {
          added: [
            {
              id: "beat",
              frame: 30,
              duration: 0,
              name: "Beat",
              note: "",
              color: "blue",
            },
          ],
        },
      },
    });

    const caption = before.timeline.clips.find((clip) => clip.id === "caption");
    if (!caption) throw new Error("The new project has no caption clip.");
    const razor = z
      .object({
        revision: z.string(),
        changes: z.object({
          clips: z.object({
            added: z.array(z.object({ id: z.string(), start: z.number() })),
            changed: z.array(z.record(z.string(), z.unknown())),
          }),
        }),
      })
      .parse(
        await mcp.result("timeline_edit", {
          expectedRevision: (marker as { revision: string }).revision,
          commands: [
            {
              type: "split",
              at: caption.start + 60,
              clipIds: ["caption"],
              ids: { caption: ["caption-tail"] },
            },
          ],
        }),
      );
    // The new piece arrives whole, so its id is known without another read.
    expect(razor.changes.clips.added).toEqual([
      expect.objectContaining({
        id: "caption-tail",
        start: caption.start + 60,
      }),
    ]);
    // A changed clip names only the fields that changed.
    expect(razor.changes.clips.changed).toEqual([
      { id: "caption", duration: 60 },
    ]);

    const full = TimelineViewSchema.parse(
      await mcp.result("timeline_edit", {
        expectedRevision: razor.revision,
        fullTimeline: true,
        commands: [{ type: "removeMarker", id: "beat" }],
      }),
    );
    expect(full).toEqual(await mcp.read());
  } finally {
    await mcp.close();
  }
});

test("timeline_read narrows to a frame range and tracks, and holds the edit ledger back unless asked", async () => {
  const mcp = await connect();
  try {
    const all = await mcp.read();
    await mcp.result("timeline_edit", {
      expectedRevision: all.revision,
      commands: [
        { type: "setMarker", frame: 10 },
        { type: "setMarker", frame: 200 },
        { type: "setClip", clipId: "caption", opacity: 0.5 },
      ],
    });
    const whole = await mcp.read();
    expect(whole.clipEdits).toBeUndefined();
    expect(
      (await mcp.read({ clipEdits: true })).clipEdits?.map(
        (edit) => edit.clipId,
      ),
    ).toEqual(["caption"]);

    const tracks = [...new Set(whole.timeline.clips.map((clip) => clip.track))];
    expect(tracks.length).toBeGreaterThan(1);
    const [track] = tracks;
    const narrowed = await mcp.read({ from: 0, to: 100, tracks: [track] });
    expect(narrowed.revision).toBe(whole.revision);
    expect(narrowed.timeline.tracks).toEqual(whole.timeline.tracks);
    expect(narrowed.timeline.clips).toEqual(
      whole.timeline.clips.filter(
        (clip) => clip.track === track && clip.start < 100,
      ),
    );
    expect(narrowed.timeline.markers.map((marker) => marker.frame)).toEqual([
      10,
    ]);
    expect(whole.agentChanges).toEqual(["caption"]);
    const captionTrack = whole.timeline.clips.find(
      ({ id }) => id === "caption",
    )?.track;
    for (const track of tracks)
      expect((await mcp.read({ tracks: [track] })).agentChanges).toEqual(
        track === captionTrack ? ["caption"] : [],
      );
  } finally {
    await mcp.close();
  }
});

test("a 1,000-clip MCP read gives track spans and its ripple returns every affected id", async () => {
  const mcp = await connect();
  try {
    const clips = Array.from({ length: 1000 }, (_, index) => {
      const id = `shot-${index}`;
      const track = index < 990 ? 0 : 1;
      const start = track === 0 ? index : (index - 989) * 10;
      const style = index === 1 ? ' style="opacity:0.5"' : "";
      const html = `<div id="${id}" class="clip" data-start="${start}" data-duration="1" data-track-index="${track}"${style}>Shot ${index}</div>`;
      return { id, track, start: start * 30, html };
    });
    await writeFile(
      join(mcp.project.path, "index.html"),
      `<main data-composition-id="main" data-fps="30" data-duration="990">${clips.map(({ html }) => html).join("")}</main>`,
    );
    const view = z.object({ revision: z.string(), timeline: z.unknown() });
    const first = view.parse(await mcp.result("timeline_read", {}));
    const configured = view.pick({ revision: true }).parse(
      await mcp.result("timeline_edit", {
        expectedRevision: first.revision,
        commands: [
          { type: "setTrack", index: 2, kind: "video", name: "Empty" },
          { type: "setMarker", frame: 301, name: "Cut" },
        ],
      }),
    );
    const summary = view.parse(await mcp.result("timeline_read", {}));
    // The loopback server must not send all 1,000 clips to the agent bridge first.
    expect(mcp.timelineBytes).toBeGreaterThan(0);
    expect(mcp.timelineBytes).toBeLessThan(8 * 1024);
    expect(summary.revision).toBe(configured.revision);
    expect(summary.timeline).toMatchObject({
      clipSummary: {
        clipCount: 1000,
        tracks: [
          { index: 0, clipCount: 990, from: 0, to: 29_700 },
          { index: 1, clipCount: 10, from: 300, to: 3030 },
          { index: 2, clipCount: 0, from: null, to: null },
        ],
        guidance: expect.stringContaining("from, to"),
        agentChangeCount: 0,
        agentMarkCount: 0,
      },
      tracks: expect.arrayContaining([
        expect.objectContaining({ index: 2, name: "Empty" }),
      ]),
      markers: [expect.objectContaining({ frame: 301 })],
    });
    expect(summary.timeline).not.toHaveProperty("clips");
    const scoped = view.parse(
      await mcp.result("timeline_read", {
        from: 300,
        to: 330,
        tracks: [1],
        replyFormat: "compact",
      }),
    );
    expect(mcp.timelineBytes).toBeLessThan(8 * 1024);
    expect(scoped.revision).toBe(summary.revision);
    expect(scoped.timeline).toMatchObject({
      clips: [{ id: "shot-990", track: 1, start: 300, duration: 30 }],
      markers: [expect.objectContaining({ frame: 301 })],
    });
    const legacy = await mcp.read({ replyFormat: "legacy" });
    expect(legacy.revision).toBe(summary.revision);
    expect(legacy.timeline.clips).toHaveLength(1000);
    expect(legacy.timeline.clips[0]).toMatchObject({
      id: "shot-0",
      opacity: null,
      enabled: true,
      fx: [],
    });
    const commands = [
      { type: "remove", clipIds: ["shot-0"], ripple: true },
      { type: "setClip", clipId: "shot-1", opacity: null },
      { type: "move", clipIds: ["shot-2"], by: 1, mode: "overwrite" },
    ];
    const edit = z.object({
      revision: z.string(),
      changes: z.object({ clips: z.unknown() }),
    });
    const delta = edit.parse(
      await mcp.result("timeline_edit", {
        expectedRevision: summary.revision,
        replyFormat: "compact",
        commands,
      }),
    );
    expect(delta.changes.clips).toEqual({
      removed: ["shot-0"],
      changed: [
        { id: "shot-1", start: 0, opacity: null },
        { id: "shot-2", start: 31 },
        { id: "shot-3", start: 61, duration: 29 },
      ],
      shifted: [{ by: -30, ids: clips.slice(4).map(({ id }) => id) }],
    });
    const editor = TimelineViewSchema.parse(
      await (await mcp.request(`/projects/${mcp.project.id}/timeline`)).json(),
    );
    expect(editor.revision).toBe(delta.revision);
    expect(editor.timeline.clips).toHaveLength(999);
    const saved = new Map(editor.timeline.clips.map((clip) => [clip.id, clip]));
    for (const clip of clips.slice(4))
      expect(saved.get(clip.id)?.start).toBe(clip.start - 30);
    expect(saved.get("shot-1")).toMatchObject({ start: 0, opacity: null });
    const pending = view.parse(await mcp.result("timeline_read", {}));
    expect(pending).not.toHaveProperty("agentChanges");
    expect(pending.timeline).toMatchObject({
      clipSummary: { agentChangeCount: 4, agentMarkCount: 2 },
    });
    expect(saved.get("shot-3")).toMatchObject({ start: 61, duration: 29 });
    const full = TimelineViewSchema.parse(
      await mcp.result("timeline_edit", {
        expectedRevision: delta.revision,
        fullTimeline: true,
        commands: [{ type: "setMarker", frame: 100 }],
      }),
    );
    expect(full.timeline.clips).toEqual(editor.timeline.clips);
    const legacyEdit = edit.parse(
      await mcp.result("timeline_edit", {
        expectedRevision: full.revision,
        replyFormat: "legacy",
        commands: [{ type: "remove", clipIds: ["shot-1"], ripple: true }],
      }),
    );
    expect(legacyEdit.changes.clips).not.toHaveProperty("shifted");
    expect(legacyEdit.changes.clips).toMatchObject({
      removed: ["shot-1"],
      changed: expect.arrayContaining([
        { id: "shot-2", start: 1 },
        { id: "shot-999", start: 2940 },
      ]),
    });
  } finally {
    await mcp.close();
  }
});

test("a project of about a hundred clips keeps detailed reads and compresses uniform ripple shifts", async () => {
  const mcp = await connect();
  try {
    // About 530 bytes a clip, as on a real dialogue edit, so 100 clips stay under the summary limit.
    const html = Array.from(
      { length: 100 },
      (_, index) =>
        `<video id="shot-${index}" class="clip" src="assets/talk-${index % 4}.mp4" data-start="${index}" data-duration="1" data-track-index="0" data-media-start="${index}"></video>`,
    ).join("");
    await writeFile(
      join(mcp.project.path, "index.html"),
      `<main data-composition-id="main" data-fps="30" data-duration="100">${html}</main>`,
    );
    const read = await mcp.read();
    expect(read.timeline.clips).toHaveLength(100);
    expect(read.timeline.clips[0]).toMatchObject({
      id: "shot-0",
      playbackRate: 1,
      opacity: null,
      fx: [],
    });
    const edit = z
      .object({
        changes: z.object({
          clips: z.object({
            shifted: z.array(
              z.object({ by: z.number(), ids: z.array(z.string()) }),
            ),
          }),
        }),
      })
      .parse(
        await mcp.result("timeline_edit", {
          expectedRevision: read.revision,
          commands: [{ type: "remove", clipIds: ["shot-0"], ripple: true }],
          replyFormat: "compact",
        }),
      );
    expect(edit.changes.clips.shifted).toEqual([
      { by: -30, ids: Array.from({ length: 99 }, (_, i) => `shot-${i + 1}`) },
    ]);
  } finally {
    await mcp.close();
  }
});

test("an agent can change one volume point without fading in an earlier mute", async () => {
  const mcp = await connect();
  try {
    const volume = [
      { t: 0, v: 0, ease: "hold" },
      { t: 1.001012, v: 1 },
      { t: 1.5, v: 1 },
    ] as const;
    const lane = JSON.stringify({
      version: 1,
      lanes: [{ target: "volume", points: volume }],
    });
    const file = join(mcp.project.path, "index.html");
    await writeFile(
      file,
      `<main data-composition-id="main" data-duration="2" data-fps="30000/1001"><audio id="take" src="voice.wav" data-start="0" data-track-index="0" data-duration="2" data-automation='${lane}'></audio></main>`,
    );
    const { revision, timeline } = z
      .object({
        revision: z.string(),
        timeline: z.object({
          clips: z.array(
            z.object({
              automation: z.object({ volume: z.array(VolumePointSchema) }),
            }),
          ),
        }),
      })
      .parse(await mcp.result("timeline_read", { replyFormat: "compact" }));
    const automation = timeline.clips[0]!.automation;
    automation.volume[2]!.gain = 0.25;
    await mcp.result("timeline_edit", {
      expectedRevision: revision,
      commands: [{ type: "setClip", clipId: "take", automation }],
    });
    const saved = TimelineViewSchema.parse(
      await (await mcp.request(`/projects/${mcp.project.id}/timeline`)).json(),
    );
    const points = parseAutomation(saved.timeline.clips[0]!.automation!)
      .lanes[0]!.points;
    expect(points).toEqual([volume[0], volume[1], { t: 1.5, v: 0.25 }]);
  } finally {
    await mcp.close();
  }
});

test("compact snapshots keep authored values and edits keep explicit resets", async () => {
  const mcp = await connect();
  try {
    const source = `<main data-composition-id="main" data-fps="30" data-duration="3">
      <video id="picture" muted src="take.mp4" data-link="pair" data-start="0" data-duration="2" data-track-index="0" data-hidden style="opacity:1;object-fit:cover"></video>
      <audio id="sound" src="take.mp4" data-link="pair" data-start="0" data-media-start="0.5" data-duration="2" data-track-index="1" data-volume="0"></audio>
    </main>`;
    await writeFile(join(mcp.project.path, "index.html"), source);
    const view = z.object({
      revision: z.string(),
      timeline: z.object({ clips: z.array(z.record(z.string(), z.unknown())) }),
    });
    const picture = view.parse(
      await mcp.result("timeline_read", {
        tracks: [0],
        replyFormat: "compact",
      }),
    );
    expect(picture.timeline.clips).toEqual([
      {
        id: "picture",
        track: 0,
        kind: "video",
        start: 0,
        duration: 60,
        mediaStart: 0,
        src: "take.mp4",
        link: "pair",
        opacity: 1,
        enabled: false,
        syncOffset: 15,
        style: { objectFit: "cover" },
      },
    ]);
    const sound = view.parse(
      await mcp.result("timeline_read", {
        tracks: [1],
        replyFormat: "compact",
      }),
    );
    expect(sound.timeline.clips).toMatchObject([
      { id: "sound", hasAudio: true, volume: 0, syncOffset: -15 },
    ]);
    const { revision } = z.object({ revision: z.string() }).parse(
      await mcp.result("timeline_edit", {
        expectedRevision: sound.revision,
        commands: [
          {
            type: "setClip",
            clipId: "sound",
            fadeIn: 5,
            automation: { volume: [{ frame: 0, gain: 1 }] },
            fx: [{ type: "limiter" }],
          },
        ],
      }),
    );
    const delta = await mcp.result("timeline_edit", {
      expectedRevision: revision,
      replyFormat: "compact",
      commands: [
        {
          type: "setClip",
          clipId: "picture",
          opacity: null,
          enabled: true,
          style: { objectFit: null },
        },
        {
          type: "setClip",
          clipId: "sound",
          volume: null,
          fadeIn: 0,
          automation: null,
          fx: [],
        },
        {
          type: "insert",
          at: 60,
          track: 0,
          clip: { id: "title", kind: "title", text: "Next", duration: 30 },
        },
      ],
    });
    expect(delta).toMatchObject({
      changes: {
        clips: {
          changed: [
            { id: "picture", opacity: null, style: {}, enabled: true },
            { id: "sound", volume: null, automation: null, fadeIn: 0, fx: [] },
          ],
          added: [
            {
              id: "title",
              start: 60,
              duration: 30,
              text: "Next",
              title: expect.objectContaining({ position: "lower-left" }),
            },
          ],
        },
      },
    });
    const updated = view.parse(
      await mcp.result("timeline_read", {
        from: 60,
        to: 90,
        replyFormat: "compact",
      }),
    );
    expect(updated.timeline.clips[0]).not.toHaveProperty("automation");
    expect(updated.timeline.clips[0]).not.toHaveProperty("enabled");
    expect(delta).toMatchObject({ revision: updated.revision });
  } finally {
    await mcp.close();
  }
});

test("setClip scale, rotation and crop answer as changed fields and read back as the clip's transform", async () => {
  const mcp = await connect();
  try {
    const before = await mcp.read();
    const edit = z
      .object({
        changes: z.object({
          clips: z.object({
            changed: z.array(z.record(z.string(), z.unknown())),
          }),
        }),
      })
      .parse(
        await mcp.result("timeline_edit", {
          expectedRevision: before.revision,
          commands: [
            {
              type: "setClip",
              clipId: "caption",
              scale: 1.1,
              rotation: 90,
              crop: { left: 40 },
            },
          ],
        }),
      );
    const transform = {
      scaleX: 1.1,
      scaleY: 1.1,
      rotation: 90,
      crop: { top: 0, right: 0, bottom: 0, left: 40 },
    };
    expect(edit.changes.clips.changed).toEqual([
      { id: "caption", ...transform },
    ]);
    const caption = (await mcp.read()).timeline.clips.find(
      (clip) => clip.id === "caption",
    );
    expect(caption).toMatchObject(transform);
  } finally {
    await mcp.close();
  }
});

test("mixing a long dialogue track answers with counts and ranges, not every clip", async () => {
  const mcp = await connect();
  try {
    expect(
      Bun.spawnSync([
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "aevalsrc='sin(2*PI*1000*t)*if(lt(mod(t,2),1),0.5,0.1)':d=100:s=8000",
        join(mcp.project.path, "voice.wav"),
      ]).exitCode,
    ).toBe(0);
    const clipIds = Array.from(
      { length: 200 },
      (_, i) => `voice-take-${i}-k7q2xa`,
    );
    await writeFile(
      join(mcp.project.path, "index.html"),
      `<main data-composition-id="main" data-duration="100" data-fps="30">${clipIds
        .map(
          (id, i) =>
            `<audio id="${id}" src="voice.wav" data-start="${i / 2}" data-media-start="${(199 - i) / 2}" data-duration="0.5" data-track-index="0"></audio>`,
        )
        .join(
          "",
        )}<audio id="bed" src="voice.wav" data-start="0" data-duration="100" data-track-index="1"></audio></main>`,
    );
    const even = await mcp.result("audio_loudness", { mode: "even", clipIds });
    expect(JSON.stringify(even).length).toBeLessThan(2_000);
    expect(even).toMatchObject({
      changeCounts: { clips: { changed: 200 } },
      measured: {
        clipCount: 200,
        measured: {
          min: expect.closeTo(-20, 0),
          max: expect.closeTo(-6, 0),
        },
        spread: { before: expect.closeTo(7, 0) },
      },
    });
    expect(even).not.toHaveProperty("measured.revision");
    const legacy = { replyFormat: "legacy" };
    const saved = (await mcp.read(legacy)).timeline.clips.map(
      ({ volume }) => volume,
    );
    expect(even).toMatchObject({
      measured: {
        volume: { min: Math.min(...saved.slice(0, 200).map(Number)) },
      },
    });
    const ducked = await mcp.result("audio_duck", { bed: "bed" });
    expect(ducked).toMatchObject({ measured: { voiceCount: 200 } });
    const { revision } = z.object({ revision: z.string() }).parse(ducked);
    const faded = await mcp.result("timeline_add_transitions", {
      clipIds,
      expectedRevision: revision,
    });
    expect(JSON.stringify(faded).length).toBeLessThan(2_000);
    expect(faded).toMatchObject({
      measured: { added: 198 },
      changeCounts: { clips: { changed: 200 } },
    });
  } finally {
    await mcp.close();
  }
}, 20_000);

test("timeline_add_transitions uses linked sound, keeps existing transitions and writes one undo step", async () => {
  const mcp = await connect();
  try {
    const path = join(mcp.project.path, "index.html");
    await writeFile(
      path,
      `<main data-composition-id="main" data-duration="6" data-fps="30">
      <audio id="a" data-link="la" src="voice.wav" data-start="0" data-duration="2" data-media-start="1" data-track-index="1"></audio>
      <audio id="b" data-link="lb" src="voice.wav" data-start="2" data-duration="2" data-media-start="1" data-track-index="1"></audio>
      <audio id="c" data-link="lc" src="voice.wav" data-start="4" data-duration="2" data-media-start="1" data-track-index="1"></audio>
      <video id="va" muted data-link="la" src="video.mp4" data-start="0" data-duration="2" data-media-start="1" data-track-index="0"></video>
      <video id="vb" muted data-link="lb" src="video.mp4" data-start="2" data-duration="2" data-media-start="2" data-track-index="0"></video>
      <video id="vc" muted data-link="lc" src="video.mp4" data-start="4" data-duration="2" data-media-start="1" data-track-index="0"></video>
    </main>`,
    );
    const initial = await mcp.read();
    const existing = { kind: "dip", alignment: "end", duration: 60 } as const;
    await mcp.result("timeline_edit", {
      expectedRevision: initial.revision,
      commands: [
        {
          type: "setTransition",
          from: "va",
          to: "vb",
          linked: false,
          transition: existing,
        },
      ],
    });
    const before = await mcp.read();
    const reply = await mcp.result("timeline_add_transitions", {
      clipIds: ["va", "vb", "vc"],
      scope: "both",
      expectedRevision: before.revision,
    });
    expect(reply).toMatchObject({
      measured: { added: 3, kept: 1, skipped: 0, shortened: 0 },
    });
    expect(
      (await mcp.read()).timeline.clips.filter((clip) => clip.transitionIn),
    ).toHaveLength(4);
    expect(
      (await mcp.read()).timeline.clips.find(({ id }) => id === "vb")
        ?.transitionIn,
    ).toEqual(existing);
    await mcp.result("history_undo", {});
    expect(
      (await mcp.read()).timeline.clips.filter((clip) => clip.transitionIn),
    ).toHaveLength(1);
  } finally {
    await mcp.close();
  }
});

test("Accept All scopes review to the composition or project and preserves notes and undo", async () => {
  const mcp = await connect();
  const path = `/projects/${mcp.project.id}`;
  try {
    await writeFile(
      join(mcp.project.path, "scene.html"),
      '<main data-composition-id="scene" data-duration="2"><div id="card" class="clip" data-start="0" data-duration="2">Card</div></main>',
    );
    const { id: noteId } = z.object({ id: z.string() }).parse(
      await mcp.result("review_add", {
        body: "Rename the clips",
        time: 0,
        compositionPath: "index.html",
      }),
    );
    await mcp.result("review_claim", { noteId });
    for (const [composition, clipId] of [
      ["index.html", "headline"],
      ["scene.html", "card"],
    ]) {
      const { revision } = await mcp.read({ composition });
      await mcp.result("timeline_edit", {
        composition,
        expectedRevision: revision,
        noteId,
        commands: [{ type: "setClip", clipId, label: "Agent label" }],
      });
    }
    await mcp.result("review_complete", { noteId, note: "Renamed both clips" });
    const ordinary = TimelineViewSchema.parse(
      await (await mcp.request(`${path}/timeline`)).json(),
    );
    expect(ordinary.agentChanges).toEqual(["headline"]);
    expect(ordinary.clipEdits).toBeUndefined();

    const history = await mcp.result("history_list", {});
    const details = await mcp.read({
      composition: "scene.html",
      clipEdits: true,
    });
    const scene = details.clipEdits?.find(({ clipId }) => clipId === "card");
    if (!scene) throw new Error("Scene edit is missing from the ledger.");
    expect(
      await mcp.result("review_accept_all", { composition: "./scene.html" }),
    ).toEqual({ accepted: 1 });
    expect(
      (await mcp.read({ composition: "scene.html" })).agentChanges,
    ).toEqual([]);
    expect((await mcp.read()).agentChanges).toEqual(["headline"]);
    expect(await mcp.result("review_accept_all", {})).toEqual({ accepted: 1 });
    const ledger = await readFile(
      join(mcp.project.path, ".cutroom/review.json"),
      "utf8",
    );
    expect(await mcp.result("review_accept_all", {})).toEqual({ accepted: 0 });
    expect(
      await readFile(join(mcp.project.path, ".cutroom/review.json"), "utf8"),
    ).toBe(ledger);
    expect(await mcp.result("history_list", {})).toEqual(history);
    const queue = z
      .object({
        items: z.array(
          z.object({
            id: z.string(),
            review: z.object({ status: z.string() }),
          }),
        ),
      })
      .parse(await mcp.result("review_list", {}));
    expect(queue.items).toContainEqual({
      id: noteId,
      review: { status: "done" },
    });

    await mcp.result("history_undo", {});
    expect(
      (
        await mcp.read({ composition: "scene.html", clipEdits: true })
      ).clipEdits?.some((edit) => edit.id === scene.id),
    ).toBe(false);
    await mcp.result("history_redo", {});
    expect(
      (await mcp.read({ composition: "scene.html", clipEdits: true }))
        .clipEdits,
    ).toContainEqual({ ...scene, accepted: true });
  } finally {
    await mcp.close();
  }
});

test("large timeline edits report counts within a bounded MCP reply", async () => {
  const mcp = await connect();
  try {
    await writeFile(
      join(mcp.project.path, "index.html"),
      '<main data-composition-id="main" data-fps="30" data-duration="500"><video id="take" src="take.mp4" data-start="0" data-duration="500" data-track-index="0"></video></main>',
    );
    const { revision } = await mcp.read();
    const reply = await mcp.client.callTool({
      name: "timeline_edit",
      arguments: {
        projectId: mcp.project.id,
        expectedRevision: revision,
        commands: Array.from({ length: 450 }, (_, i) => ({
          type: "split",
          at: (i + 1) * 30,
        })),
      },
    });
    expect(reply.isError).not.toBe(true);
    const bytes = Buffer.byteLength(JSON.stringify(reply));
    console.log(`450 splits: ${bytes} bytes`);
    expect(bytes).toBeLessThanOrEqual(16 * 1024);
    const saved = z
      .object({ result: z.object({ revision: z.string() }) })
      .parse(reply.structuredContent);
    expect(reply.structuredContent).toMatchObject({
      historyId: expect.any(String),
      result: {
        revision: saved.result.revision,
        changeCounts: { clips: { added: 450, changed: 1, removed: 0 } },
        guidance: expect.stringContaining("timeline_read"),
      },
    });
    const editor = TimelineViewSchema.parse(
      await (await mcp.request(`/projects/${mcp.project.id}/timeline`)).json(),
    );
    expect(editor.revision).toBe(saved.result.revision);
    expect(editor.timeline.clips).toHaveLength(451);
  } finally {
    await mcp.close();
  }
});

test("a client reading only text undoes its own timeline edit by the reply's historyId while the owner edits too", async () => {
  const mcp = await connect();
  try {
    const textReply = z.object({
      content: z.array(z.object({ text: z.string() })),
      structuredContent: z.object({ historyId: z.string().optional() }),
    });
    const edit = async (commands: unknown[]) =>
      textReply.parse(
        await mcp.client.callTool({
          name: "timeline_edit",
          arguments: {
            projectId: mcp.project.id,
            expectedRevision: (await mcp.read()).revision,
            commands,
          },
        }),
      );
    const historyLine = (lines: { text: string }[]) =>
      lines.flatMap(({ text }) => text.match(/^historyId: (\S+)$/)?.[1] ?? []);

    const agent = await edit([{ type: "setMarker", frame: 30, name: "Cue" }]);
    const [historyId] = historyLine(agent.content);
    expect(historyId).toBe(agent.structuredContent.historyId!);
    expect(agent.content.at(-1)!.text).toBe("Set marker at 00:00:01:00");

    const clipId = (await mcp.read()).timeline.clips[0]!.id;
    const owner = await mcp.request(
      `/projects/${mcp.project.id}/commands`,
      "POST",
      {
        expectedRevision: (await mcp.read()).revision,
        commands: [{ type: "setClip", clipId, opacity: 0.5 }],
      },
    );
    expect(owner.status).toBe(200);

    const unchanged = await edit([
      { type: "setMarker", id: "marker-1", name: "Cue" },
    ]);
    expect(historyLine(unchanged.content)).toEqual([]);
    expect(unchanged.structuredContent.historyId).toBeUndefined();
    expect(unchanged.content.at(-1)!.text).toBe("Changed nothing");

    await mcp.result("history_undo", { entryId: historyId });
    const after = await mcp.read();
    expect(after.timeline.markers).toEqual([]);
    expect(after.timeline.clips.find(({ id }) => id === clipId)?.opacity).toBe(
      0.5,
    );
  } finally {
    await mcp.close();
  }
});

test("a field no tool knows refuses the whole edit and names the one that was meant", async () => {
  const mcp = await connect();
  try {
    const before = await mcp.read();
    const clip = before.timeline.clips[0]!;
    const refusal = async (
      commands: Record<string, unknown>[],
      args: Record<string, unknown> = {},
    ) => {
      const reply = await mcp.client.callTool({
        name: "timeline_edit",
        arguments: {
          projectId: mcp.project.id,
          expectedRevision: before.revision,
          commands,
          ...args,
        },
      });
      expect(reply.isError).toBe(true);
      return z
        .tuple([z.object({ text: z.string() })], z.unknown())
        .parse(reply.content)[0]
        .text.replace(/^.* for tool timeline_edit: /, "");
    };
    const set = { type: "setClip", clipId: clip.id };
    expect(
      await refusal([
        { ...set, opacity: 0.5 },
        { ...set, opacity: 0.5, fadein: 10 },
      ]),
    ).toBe("Unknown field at commands[1].fadein. Did you mean fadeIn?");
    expect(
      await refusal([{ ...set, opacity: 0.5 }], { Label: "Fade the title" }),
    ).toBe("Unknown field at Label. Did you mean label?");
    expect(await refusal([{ ...set, keyframes: { opacty: [] } }])).toBe(
      "Unknown field at commands[0].keyframes.opacty. Did you mean opacity?",
    );
    expect(
      await refusal([{ ...set, fx: [{ type: "limiter", enabeld: false }] }]),
    ).toBe("Unknown field at commands[0].fx[0].enabeld. Did you mean enabled?");
    expect(
      await refusal(Array.from({ length: 30 }, () => ({ ...set, gain: 0.5 }))),
    ).toMatch(
      /^Unknown field at commands\[0\]\.gain, and 29 more like it\. The fields are type, clipId, .*volume/,
    );
    expect(
      await refusal(
        Array.from({ length: 30 }, () => ({ ...set, volume: "loud" })),
      ),
    ).toBe(
      "Invalid input: expected number, received string at commands[0].volume, and 29 more like it",
    );
    expect((await mcp.read()).revision).toBe(before.revision);
  } finally {
    await mcp.close();
  }
});

test("an agent can correct a mistaken or unknown command from the refusal alone", async () => {
  const mcp = await connect();
  try {
    const { revision } = await mcp.read();
    const help = async (...commands: Record<string, unknown>[]) => {
      const reply = await mcp.client.callTool({
        name: "timeline_edit",
        arguments: {
          projectId: mcp.project.id,
          expectedRevision: revision,
          commands,
        },
      });
      expect(reply.isError).toBe(true);
      return z
        .array(z.object({ text: z.string() }))
        .parse(reply.content)
        .slice(1)
        .map(({ text }) => text);
    };
    const [guide, ...more] = await help(
      { type: "setMarker", frame: 0 },
      { type: "remove", ripple: true },
      { type: "remove", ripple: true },
    );
    expect(more).toEqual([]);
    expect(guide).toContain("\nremove // Lift or ripple delete clips");
    expect(guide).toContain('  type: "remove"\n  clipIds: [string, ...]');
    expect(guide).not.toContain("setMarker");

    const [list, closest] = await help({ type: "removeRangs", ranges: [] });
    expect(list).toContain("\nsplit: Razor clips and their linked partners");
    expect(closest).toContain('  type: "removeRange"');
    expect(closest).toContain('  type: "removeRanges"');
    expect(await help({ type: "blade", at: 30 })).toEqual([list!]);
  } finally {
    await mcp.close();
  }
});

test("timeline_commands gives every field and note of the commands it is asked for", async () => {
  const mcp = await connect();
  try {
    const read = async (args: object) => {
      const reply = await mcp.client.callTool({
        name: "timeline_commands",
        arguments: { ...args },
      });
      return z.tuple([z.object({ text: z.string() })]).parse(reply.content)[0]
        .text;
    };
    const guidance = (schema: unknown): string[] => {
      if (typeof schema !== "object" || schema === null) return [];
      return Object.entries(schema).flatMap(([key, value]) => {
        if (key === "description") return [String(value)];
        if (key === "properties")
          return Object.entries(
            z.record(z.string(), z.unknown()).parse(value),
          ).flatMap(([field, item]) => [field, ...guidance(item)]);
        return guidance(value);
      });
    };
    for (const option of CommandSchema.options) {
      const name = option.shape.type.value;
      const text = await read({ commands: [name] });
      expect(
        guidance(z.toJSONSchema(option, { io: "input" })).filter(
          (piece) => !text.includes(piece),
        ),
        name,
      ).toEqual([]);
    }
    const several = await read({ commands: ["remove", "trim"] });
    expect(several).toContain("\nremove // ");
    expect(several).toContain("\ntrim // ");
    expect(several).not.toContain("\nmove // ");
    expect((await read({})).split("\n")).toHaveLength(
      CommandSchema.options.length,
    );
  } finally {
    await mcp.close();
  }
});

test("history_list pages back from the newest entries without changing session undo", async () => {
  const mcp = await connect();
  try {
    let { revision } = await mcp.read();
    for (const frame of [1, 2, 3, 4, 5, 6]) {
      const result = z.object({ revision: z.string() }).parse(
        await mcp.result("timeline_edit", {
          expectedRevision: revision,
          commands: [{ type: "setMarker", frame }],
        }),
      );
      revision = result.revision;
    }
    const page = z.object({
      entries: z.array(
        z.object({ id: z.string(), label: z.string(), mine: z.boolean() }),
      ),
      nextBefore: z.string().nullable(),
      nextUndo: z.object({ id: z.string() }),
    });
    const history = async (args: Record<string, unknown>) => {
      const reply = await mcp.client.callTool({
        name: "history_list",
        arguments: { projectId: mcp.project.id, limit: 2, ...args },
      });
      expect(reply.isError).not.toBe(true);
      console.log(
        `history page: ${Buffer.byteLength(JSON.stringify(reply))} bytes`,
      );
      const result = z
        .object({ result: z.unknown() })
        .parse(reply.structuredContent).result;
      expect(
        z.object({ entries: z.array(z.unknown()) }).parse(result).entries,
      ).toHaveLength(2);
      return page.parse(result);
    };
    const newest = await history({});
    const older = await history({ before: newest.nextBefore });
    expect(newest.entries.map(({ label }) => label)).toEqual([
      "Set marker at 00:00:00:05",
      "Set marker at 00:00:00:06",
    ]);
    expect(older.entries.map(({ label }) => label)).toEqual([
      "Set marker at 00:00:00:03",
      "Set marker at 00:00:00:04",
    ]);
    expect(older.entries.every(({ mine }) => mine)).toBe(true);
    expect(older.nextUndo).toEqual(newest.nextUndo);
    expect(newest.nextUndo.id).toBe(newest.entries[1]?.id);
    const owner = await (
      await mcp.request(`/projects/${mcp.project.id}/history`)
    ).json();
    expect(
      z.object({ entries: z.array(z.unknown()) }).parse(owner).entries.length,
    ).toBeGreaterThanOrEqual(6);
  } finally {
    await mcp.close();
  }
});

test("media_list groups 1,000 clip uses by file and returns a page", async () => {
  const mcp = await connect();
  try {
    const sources = ["a.wav", "b.wav", "c.wav"];
    const audio = Bun.spawnSync([
      "ffmpeg",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=8000:cl=mono",
      "-t",
      "1",
      join(mcp.project.path, sources[0]!),
    ]);
    expect(audio.exitCode, audio.stderr.toString()).toBe(0);
    const wav = await readFile(join(mcp.project.path, sources[0]!));
    await Promise.all(
      sources
        .slice(1)
        .map((src) => writeFile(join(mcp.project.path, src), wav)),
    );
    const html = Array.from(
      { length: 1000 },
      (_, i) =>
        `<audio id="clip-${i}" src="${sources[i % sources.length]}" data-start="${i}" data-duration="1" data-track-index="1"></audio>`,
    ).join("");
    await writeFile(
      join(mcp.project.path, "index.html"),
      `<main data-composition-id="main" data-duration="1000">${html}</main>`,
    );
    const page = z.object({
      media: z.array(
        z.object({
          mediaPath: z.string(),
          kind: z.literal("audio"),
          uses: z.number(),
        }),
      ),
      total: z.number(),
      nextOffset: z.number().nullable(),
    });
    const list = async (offset: number) => {
      const reply = await mcp.client.callTool({
        name: "media_list",
        arguments: { projectId: mcp.project.id, limit: 2, offset },
      });
      expect(reply.isError).not.toBe(true);
      const bytes = Buffer.byteLength(JSON.stringify(reply));
      console.log(`media page: ${bytes} bytes`);
      expect(bytes).toBeLessThan(4096);
      return z.object({ result: page }).parse(reply.structuredContent).result;
    };
    expect(await list(0)).toEqual({
      media: [
        { mediaPath: "a.wav", kind: "audio", uses: 334 },
        { mediaPath: "b.wav", kind: "audio", uses: 333 },
      ],
      total: 3,
      nextOffset: 2,
    });
    expect(await list(2)).toEqual({
      media: [{ mediaPath: "c.wav", kind: "audio", uses: 333 }],
      total: 3,
      nextOffset: null,
    });
    // Script's Footage lists each file once, not each of its 1,000 clips.
    const owner = MediaListSchema.parse(
      await (await mcp.request(`/projects/${mcp.project.id}/media`)).json(),
    );
    expect(owner.media.map(({ mediaPath, uses }) => [mediaPath, uses])).toEqual(
      [
        ["a.wav", 334],
        ["b.wav", 333],
        ["c.wav", 333],
      ],
    );
  } finally {
    await mcp.close();
  }
});

test("timeline_edit refuses a ripple delete that would remove unselected clips and says where", async () => {
  const mcp = await connect();
  try {
    await writeFile(
      join(mcp.project.path, "index.html"),
      `<main data-composition-id="main" data-duration="3"><video id="a" src="a.mp4" data-start="0" data-duration="1" data-track-index="0"></video><video id="b" src="b.mp4" data-start="1" data-duration="1" data-track-index="0"></video><audio id="music" src="music.wav" data-start="0" data-duration="2" data-track-index="1"></audio></main>`,
    );
    const before = await mcp.read();
    const refused = await mcp.client.callTool({
      name: "timeline_edit",
      arguments: {
        projectId: mcp.project.id,
        expectedRevision: before.revision,
        commands: [{ type: "remove", clipIds: ["a", "music"], ripple: true }],
      },
    });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain(
      "Would also remove 1 clip on V1, because music.wav is selected. Deselect it to ripple delete the rest.",
    );
    expect(JSON.stringify(refused.content)).toContain(
      String.raw`\"clipIds\":[\"music\"]`,
    );
    expect(JSON.stringify(refused.content)).toContain(
      String.raw`\"reason\":\"long_selected\"`,
    );
    expect(await mcp.read()).toEqual(before);
    // A ripple trim of the bed would take b off V1 whole.
    const trim = await mcp.client.callTool({
      name: "timeline_edit",
      arguments: {
        projectId: mcp.project.id,
        expectedRevision: before.revision,
        commands: [
          {
            type: "trim",
            clipId: "music",
            edge: "end",
            to: 25,
            ripple: true,
          },
        ],
      },
    });
    expect(trim.isError).toBe(true);
    expect(JSON.stringify(trim.content)).toContain(
      "Would also remove 1 clip on V1. Lift it with X first, or move it out of the way.",
    );
    expect(await mcp.read()).toEqual(before);
  } finally {
    await mcp.close();
  }
});

test("a ripple trim that lengthens a talking head lengthens the bed under it, undoes, and an agent's names the gap it left", async () => {
  const mcp = await connect();
  try {
    // A talking head and the next shot, a bed under both, and two B-roll shots meeting at the cut.
    // The bed is 6 s of music, room to play on.
    const ffmpeg = Bun.spawnSync([
      "ffmpeg",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=6",
      "-c:a",
      "aac",
      join(mcp.project.path, "bed.m4a"),
    ]);
    expect(ffmpeg.exitCode).toBe(0);
    await writeFile(
      join(mcp.project.path, "index.html"),
      `<main data-composition-id="main" data-width="96" data-height="54" data-fps="30" data-duration="4"><video id="head" src="head.mp4" muted data-start="0" data-duration="2" data-track-index="0"></video><video id="next" src="next.mp4" muted data-start="2" data-duration="2" data-track-index="0"></video><audio id="bed" src="bed.m4a" data-start="0" data-duration="4" data-track-index="1"></audio><video id="before" src="a.mp4" muted data-start="1" data-duration="1" data-track-index="2"></video><video id="after" src="b.mp4" muted data-start="2" data-duration="1" data-track-index="2"></video></main>`,
    );
    const before = await mcp.read();
    const trim = {
      type: "trim",
      clipId: "head",
      edge: "end",
      to: 90,
      ripple: true,
    };
    const layout = (view: typeof before) =>
      view.timeline.clips.map(({ id, start, duration }) => [
        id,
        start,
        duration,
      ]);
    const lengthened = [
      ["head", 0, 90],
      ["next", 90, 60],
      ["bed", 0, 150],
      ["before", 30, 30],
      ["after", 90, 30],
    ];
    const owner = await mcp.request(
      `/projects/${mcp.project.id}/commands`,
      "POST",
      {
        expectedRevision: before.revision,
        commands: [trim],
      },
    );
    expect(owner.status).toBe(200);
    expect(layout(await mcp.read())).toEqual(lengthened);
    await mcp.request(`/projects/${mcp.project.id}/history/undo`, "POST", {});
    expect((await mcp.read()).timeline).toEqual(before.timeline);
    await mcp.request(`/projects/${mcp.project.id}/history/redo`, "POST", {});
    expect(layout(await mcp.read())).toEqual(lengthened);
    await mcp.request(`/projects/${mcp.project.id}/history/undo`, "POST", {});

    // The reply's last line, which the agent panel shows, names the gap the trim left on V2.
    const agent = z
      .object({ content: z.array(z.object({ text: z.string() })) })
      .parse(
        await mcp.client.callTool({
          name: "timeline_edit",
          arguments: {
            projectId: mcp.project.id,
            expectedRevision: (await mcp.read()).revision,
            commands: [trim],
          },
        }),
      );
    expect(layout(await mcp.read())).toEqual(lengthened);
    expect(agent.content.at(-1)!.text).toBe(
      "Extended head.mp4 by 1 s, with ripple, left a gap on V2 in 1 place",
    );
  } finally {
    await mcp.close();
  }
});

test("a slower speed lengthens the bed under it, rejoins after speeding up, undoes, and an agent's names the gap it left", async () => {
  const mcp = await connect();
  try {
    const ffmpeg = Bun.spawnSync([
      "ffmpeg",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=8",
      "-c:a",
      "aac",
      join(mcp.project.path, "bed.m4a"),
    ]);
    expect(ffmpeg.exitCode).toBe(0);
    await writeFile(
      join(mcp.project.path, "index.html"),
      `<main data-composition-id="main" data-width="96" data-height="54" data-fps="30" data-duration="4"><video id="head" src="head.mp4" muted data-start="0" data-duration="2" data-track-index="0"></video><video id="next" src="next.mp4" muted data-start="2" data-duration="2" data-track-index="0"></video><audio id="bed" src="bed.m4a" data-start="0" data-duration="4" data-track-index="1"></audio><video id="before" src="a.mp4" muted data-start="1" data-duration="1" data-track-index="2"></video><video id="after" src="b.mp4" muted data-start="2" data-duration="1" data-track-index="2"></video></main>`,
    );
    const before = await mcp.read();
    const slow = { type: "setSpeed", clipId: "head", speed: 0.5 };
    const layout = (view: typeof before) =>
      view.timeline.clips.map(({ id, start, duration }) => [
        id,
        start,
        duration,
      ]);
    const slowed = [
      ["head", 0, 120],
      ["next", 120, 60],
      ["bed", 0, 180],
      ["before", 30, 30],
      ["after", 120, 30],
    ];
    const owner = await mcp.request(
      `/projects/${mcp.project.id}/commands`,
      "POST",
      {
        expectedRevision: before.revision,
        commands: [slow],
      },
    );
    expect(owner.status).toBe(200);
    expect(layout(await mcp.read())).toEqual(slowed);
    await mcp.request(`/projects/${mcp.project.id}/history/undo`, "POST", {});
    expect((await mcp.read()).timeline).toEqual(before.timeline);
    await mcp.request(`/projects/${mcp.project.id}/history/redo`, "POST", {});
    expect(layout(await mcp.read())).toEqual(slowed);
    await mcp.request(`/projects/${mcp.project.id}/history/undo`, "POST", {});

    // Speeding up cuts the bed (1.5x trims only part of V2's clip); slowing back to 100% rejoins it into one clip again.
    const faster = await mcp.request(
      `/projects/${mcp.project.id}/commands`,
      "POST",
      {
        expectedRevision: (await mcp.read()).revision,
        commands: [{ type: "setSpeed", clipId: "head", speed: 1.5 }],
      },
    );
    expect(faster.status).toBe(200);
    expect(
      (await mcp.read()).timeline.clips.filter(({ track }) => track === 1),
    ).toHaveLength(2);
    const restored = await mcp.request(
      `/projects/${mcp.project.id}/commands`,
      "POST",
      {
        expectedRevision: (await mcp.read()).revision,
        commands: [{ type: "setSpeed", clipId: "head", speed: 1 }],
      },
    );
    expect(restored.status).toBe(200);
    expect(
      (await mcp.read()).timeline.clips
        .filter(({ track }) => track === 1)
        .map(({ id, start, duration }) => [id, start, duration]),
    ).toEqual([["bed", 0, 120]]);
    await mcp.request(`/projects/${mcp.project.id}/history/undo`, "POST", {});
    await mcp.request(`/projects/${mcp.project.id}/history/undo`, "POST", {});

    // The reply's last line, which the agent panel shows, names the gap the speed change left on V2.
    const agent = z
      .object({ content: z.array(z.object({ text: z.string() })) })
      .parse(
        await mcp.client.callTool({
          name: "timeline_edit",
          arguments: {
            projectId: mcp.project.id,
            expectedRevision: (await mcp.read()).revision,
            commands: [slow],
          },
        }),
      );
    expect(layout(await mcp.read())).toEqual(slowed);
    expect(agent.content.at(-1)!.text).toBe(
      "Set speed to 50% for head.mp4, left a gap on V2 in 1 place",
    );
  } finally {
    await mcp.close();
  }
});

test("history_undo takes back an edit with this session's later edits in its way, never another author's", async () => {
  const mcp = await connect();
  try {
    const retitle = async (clipId: string, text: string) => {
      const { revision } = await mcp.read();
      const answer = await mcp.client.callTool({
        name: "timeline_edit",
        arguments: {
          projectId: mcp.project.id,
          expectedRevision: revision,
          commands: [{ type: "setClip", clipId, text }],
        },
      });
      return z
        .object({ structuredContent: z.object({ historyId: z.string() }) })
        .parse(answer).structuredContent.historyId;
    };
    const refused = async (args: Record<string, unknown>) => {
      const answer = await mcp.client.callTool({
        name: "history_undo",
        arguments: { projectId: mcp.project.id, ...args },
      });
      expect(answer.isError).toBe(true);
      return z
        .object({
          structuredContent: z.object({
            result: z.object({
              conflict: z.object({
                blocking: z.array(z.object({ id: z.string() })),
                undoTogether: z
                  .object({
                    entryId: z.string(),
                    withEntries: z.array(z.string()),
                  })
                  .optional(),
              }),
            }),
          }),
        })
        .parse(answer).structuredContent.result.conflict;
    };
    const words = async () => {
      const { clips } = (await mcp.read()).timeline;
      return ["headline", "caption"].map(
        (id) => clips.find((clip) => clip.id === id)?.text,
      );
    };

    const first = await retitle("headline", "First");
    const second = await retitle("headline", "Second");
    await retitle("caption", "Kept");
    const { undoTogether } = await refused({ entryId: first });
    expect(undoTogether).toEqual({ entryId: first, withEntries: [second] });
    await mcp.result("history_undo", undoTogether!);
    expect(await words()).toEqual(["Replies", "Kept"]);

    const mine = await retitle("headline", "Mine");
    const response = await mcp.app.request(
      `/api/cutroom/projects/${mcp.project.id}/commands`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedRevision: (await mcp.read()).revision,
          commands: [{ type: "setClip", clipId: "headline", text: "Owner's" }],
        }),
      },
    );
    const owner = response.headers.get("x-cutroom-history-entry")!;
    const conflict = await refused({ entryId: mine });
    expect(conflict.undoTogether).toBeUndefined();
    expect(conflict.blocking.map(({ id }) => id)).toEqual([owner]);
    const forced = await mcp.client.callTool({
      name: "history_undo",
      arguments: {
        projectId: mcp.project.id,
        entryId: mine,
        withEntries: [owner],
      },
    });
    expect(forced.isError).toBe(true);
    expect(await words()).toEqual(["Owner's", "Kept"]);
  } finally {
    await mcp.close();
  }
});
