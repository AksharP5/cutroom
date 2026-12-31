import { expect, test } from "bun:test";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { parseAutomation } from "@hyperframes/core/audio-automation";
import { normalizeCarveSettings } from "@hyperframes/core/audio-carve";
import { parseAudioFxChain } from "@hyperframes/core/audio-fx";
import {
  MAX_AUDIO_GAIN,
  MAX_AUDIO_GAIN_DB,
} from "@hyperframes/core/audio-gain";
import { volumePoints } from "../src/shared/timeline/mix";
import { projectViews } from "../src/server/projects/view";
import {
  ProjectDocumentSchema,
  ProjectSummarySchema,
} from "../src/shared/project";
import { applyAll } from "../src/shared/timeline/apply";
import type { CommandInput, Timeline } from "../src/shared/timeline/schema";
import {
  CLIPBOARD_HISTORY,
  ClipboardSchema,
  CommandSchema,
  EDIT_HISTORY_HEADER,
  TimelineViewSchema,
} from "../src/shared/timeline/schema";
import { createMcpHttpHandler } from "../src/server/mcp/server";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { readTrackMix } from "../src/server/timeline/mix";
import { projectFixture } from "./project-fixture";
import { addStarterClips } from "./starter-clips";

test("existing track settings inherit sync lock once from auto-select", () => {
  const { timelines } = ProjectDocumentSchema.parse({
    schemaVersion: 2,
    annotations: [],
    transcripts: [],
    timelines: {
      "index.html": {
        tracks: [
          {
            index: 0,
            kind: "video",
            name: null,
            locked: false,
            autoSelect: true,
          },
          {
            index: 1,
            kind: "audio",
            name: null,
            locked: false,
            autoSelect: false,
          },
          {
            index: 2,
            kind: "audio",
            name: null,
            locked: false,
            autoSelect: false,
            syncLock: true,
          },
        ],
        markers: [],
        range: { in: null, out: null },
      },
    },
  });
  expect(
    timelines["index.html"]?.tracks.map(({ syncLock }) => syncLock),
  ).toEqual([true, false, true]);
});

const timelineFixture = async () => {
  const fixture = await projectFixture();
  fixture.app.route(
    "/api/cutroom",
    createTimelineRoutes(fixture.store, fixture.review),
  );
  const project = await fixture.store.create({ name: "Timeline" });
  await addStarterClips(project);
  const files = () =>
    Promise.all(
      ["index.html", "cutroom.json"].map((file) =>
        readFile(join(project.path, file), "utf8"),
      ),
    );
  return { ...fixture, project, files };
};

async function stepMcp(
  client: Client,
  projectId: string,
  action: "undo" | "redo" = "undo",
) {
  const reply = await client.callTool({
    name: `history_${action}`,
    arguments: { projectId },
  });
  expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
  expect(reply.structuredContent).toMatchObject({
    result: { entry: { id: expect.any(String) } },
  });
}

test("a project summary reports the picture size and length the editor would show", async () => {
  const fixture = await timelineFixture();
  try {
    const summary = async (id: string, composition?: string) => {
      const query = composition
        ? `?composition=${encodeURIComponent(composition)}`
        : "";
      return ProjectSummarySchema.parse(
        await (await fixture.request(`/projects/${id}/summary${query}`)).json(),
      );
    };
    const portrait = await fixture.store.create({
      name: "Portrait",
      width: 1080,
      height: 1920,
      duration: 20,
    });
    await addStarterClips(portrait);
    expect(await summary(portrait.id)).toEqual({
      width: 1080,
      height: 1920,
      duration: 20,
      clips: 3,
    });
    await mkdir(join(portrait.path, "compositions"));
    await writeFile(
      join(portrait.path, "compositions", "Title card.html"),
      `<template><div data-composition-id="title" data-width="1280" data-height="720" data-duration="4"><div id="credit" class="clip" data-start="0" data-duration="3" data-track-index="0">Credits</div></div></template>`,
    );
    expect(await summary(portrait.id, "compositions/Title card.html")).toEqual({
      width: 1280,
      height: 720,
      duration: 4,
      clips: 1,
    });
    // No authored size or length: the size the preview renders at, and the end of the last clip.
    await writeFile(
      join(fixture.project.path, "index.html"),
      `<!doctype html><html><body><main id="main" data-composition-id="main" data-fps="30"><div id="card" class="clip" data-start="1" data-duration="2.5" data-track-index="0"></div></main></body></html>`,
    );
    expect(await summary(fixture.project.id)).toEqual({
      width: 1920,
      height: 1080,
      duration: 3.5,
      clips: 1,
    });
    await writeFile(join(fixture.project.path, "index.html"), "<p>notes</p>");
    expect(
      (await fixture.request(`/projects/${fixture.project.id}/summary`)).status,
    ).toBe(422);
  } finally {
    await fixture.close();
  }
});

test("outside HTML uses persisted mute and solo on read without a history write or undo loop", async () => {
  const fixture = await timelineFixture();
  const { project } = fixture;
  const endpoint = `/projects/${project.id}/timeline`;
  const read = async () =>
    TimelineViewSchema.parse(await (await fixture.request(endpoint)).json());
  try {
    const view = await read();
    const response = await fixture.request(
      `/projects/${project.id}/commands`,
      "POST",
      {
        expectedRevision: view.revision,
        commands: [
          {
            type: "setTrack",
            index: 3,
            kind: "audio",
            name: "Voice",
            solo: true,
          },
          {
            type: "setTrack",
            index: 4,
            kind: "audio",
            name: "Music",
            muted: true,
          },
        ],
      },
    );
    expect(response.status).toBe(200);
    const index = join(project.path, "index.html");
    await writeFile(
      index,
      (await readFile(index, "utf8")).replace(
        "</main>",
        `
      <audio id="music" src="music.wav" data-start="0" data-duration="2" data-track-index="4"></audio>
      <audio id="new-track" src="music.wav" data-start="0" data-duration="2" data-track-index="5"></audio>
      <video id="embedded" src="picture.mp4" data-start="0" data-duration="2" data-track-index="6"></video>
    </main>`,
      ),
    );
    const mixed = await read();
    expect(
      mixed.timeline.clips
        .filter((clip) => ["music", "new-track", "embedded"].includes(clip.id))
        .every((clip) => clip.enabled),
    ).toBe(true);
    const raw = await readFile(index, "utf8");
    const [prepared] = await readTrackMix(fixture.store, project);
    const written = prepared!.html;
    expect(written).toMatch(
      /id="music"[^>]*data-hidden="" data-cutroom-track-hidden=""/,
    );
    expect(written).toMatch(
      /id="new-track"[^>]*data-hidden="" data-cutroom-track-hidden=""/,
    );
    expect(written).toMatch(/id="embedded"[^>]*muted="" data-cutroom-muted=""/);
    expect(await read()).toEqual(mixed);
    expect(await readFile(index, "utf8")).toBe(raw);
    expect((await readTrackMix(fixture.store, project))[0]!.html).toBe(written);
    const undo = await fixture.request(
      `/projects/${project.id}/history/undo`,
      "POST",
      {},
    );
    expect(undo.status).toBe(200);
    expect(
      (await read()).timeline.tracks.every(
        ({ muted, solo }) => !muted && !solo,
      ),
    ).toBe(true);
    expect(await readFile(index, "utf8")).toBe(raw);
  } finally {
    await fixture.close();
  }
});

test("a command batch is atomic, one undo step, and refuses stale revisions", async () => {
  const fixture = await timelineFixture();
  const { project } = fixture;
  try {
    const original = await fixture.files();
    const history = async () =>
      z
        .object({
          entries: z.array(z.object({ id: z.string(), label: z.string() })),
        })
        .parse(
          await (
            await fixture.request(`/projects/${project.id}/history`)
          ).json(),
        ).entries;
    const read = TimelineViewSchema.parse(
      await (await fixture.request(`/projects/${project.id}/timeline`)).json(),
    );
    expect(read.timeline.clips.map((clip) => clip.id)).toEqual([
      "rule",
      "headline",
      "caption",
    ]);
    const post = (body: unknown) =>
      fixture.request(`/projects/${project.id}/commands`, "POST", body);

    const failed = await post({
      expectedRevision: read.revision,
      commands: [
        { type: "split", at: 180 },
        { type: "remove", clipIds: ["missing"] },
      ],
    });
    expect(failed.status).toBe(422);
    expect(await failed.json()).toMatchObject({
      code: "not_found",
      command: 1,
    });
    expect(await fixture.files()).toEqual(original);
    expect(await history()).toHaveLength(0);

    for (const [point, status] of [
      [{ frame: 30, value: { left: 20 } }, 422],
      [
        { frame: 30, clipId: "caption", property: "scale", value: { x: 2 } },
        400,
      ],
    ] as const) {
      const rejected = await post({
        expectedRevision: read.revision,
        commands: [
          { type: "setClip", clipId: "caption", opacity: 0.5 },
          {
            type: "setKeyframes",
            clipId: "headline",
            property: "position",
            points: [{ frame: 0, value: { x: 5 } }, point],
          },
        ],
      });
      expect(rejected.status).toBe(status);
      expect(await fixture.files()).toEqual(original);
      expect(await history()).toHaveLength(0);
    }

    const edited = await post({
      expectedRevision: read.revision,
      label: "Tighten intro",
      commands: [
        // The caller names the right halves, so it can remove them in the same batch.
        {
          type: "split",
          at: 180,
          ids: {
            rule: ["rule-b"],
            headline: ["headline-b"],
            caption: ["caption-b"],
          },
        },
        {
          type: "remove",
          clipIds: ["rule-b", "headline-b", "caption-b"],
          ripple: true,
        },
        { type: "setTrack", index: 2, locked: true },
        { type: "setMarker", frame: 90, name: "Beat", color: "green" },
      ],
    });
    expect(edited.status).toBe(200);
    const historyId = edited.headers.get(EDIT_HISTORY_HEADER);
    const view = TimelineViewSchema.parse(await edited.json());
    expect(view.timeline.duration).toBe(180);
    expect(view.timeline.clips.map((clip) => clip.duration)).toEqual([
      180, 180, 180,
    ]);
    expect(view.timeline.markers.map((marker) => marker.name)).toEqual([
      "Beat",
    ]);
    expect(view.timeline.markers[0]?.color).toBe("green");
    const saved = await (
      await fixture.request(`/projects/${project.id}/timeline`)
    ).json();
    expect(TimelineViewSchema.parse(saved)).toEqual(view);
    const entries = await history();
    expect(entries.map(({ label }) => label)).toEqual(["Tighten intro"]);
    expect(historyId).toBe(entries[0]?.id);

    const stale = await post({
      expectedRevision: read.revision,
      commands: [{ type: "setRange", in: 0 }],
    });
    expect(stale.status).toBe(409);

    const undo = await fixture.request(
      `/projects/${project.id}/history/undo`,
      "POST",
    );
    expect(undo.status).toBe(200);
    expect(await fixture.files()).toEqual(original);
  } finally {
    await fixture.close();
  }
});

test("command receipts and review rows use the committed edit even when history advances", async () => {
  const f = await timelineFixture();
  const base = `/projects/${f.project.id}`;
  const history = await f.store.history(f.project);
  const commit = f.store.mutateWithEntry;
  let outsideRevision = 0;
  f.store.mutateWithEntry = async (project, label, work, who, options) => {
    const result = await commit(project, label, work, who, options);
    await writeFile(
      join(project.path, "outside.js"),
      `const later = ${++outsideRevision};`,
    );
    await history.checkpoint();
    return result;
  };
  try {
    const before = TimelineViewSchema.parse(
      await (await f.request(`${base}/timeline`)).json(),
    );
    const edit = await f.request(`${base}/commands`, "POST", {
      expectedRevision: before.revision,
      label: "Change the heading",
      commands: [{ type: "setClip", clipId: "headline", text: "Edited" }],
    });
    const body = await edit.json();
    expect(edit.status).toBe(200);
    const [committed, later] = history.list();
    expect(committed).toMatchObject({ label: "Change the heading" });
    expect(later).toMatchObject({ who: { kind: "outside" } });
    expect(edit.headers.get(EDIT_HISTORY_HEADER)).toBe(committed?.id);
    expect(body).toEqual(await (await f.request(`${base}/timeline`)).json());
    expect(body).not.toHaveProperty("historyId");
    const detail = TimelineViewSchema.parse(
      await (await f.request(`${base}/timeline?clipEdits=1`)).json(),
    );
    expect(detail.clipEdits).toContainEqual(
      expect.objectContaining({ clipId: "headline", historyId: committed?.id }),
    );
    const noOp = await f.request(`${base}/commands`, "POST", {
      expectedRevision: detail.revision,
      commands: [{ type: "setClip", clipId: "headline", text: "Edited" }],
    });
    expect(noOp.status).toBe(200);
    expect(noOp.headers.get(EDIT_HISTORY_HEADER)).toBeNull();
    expect(history.list().at(-1)?.who.kind).toBe("outside");
  } finally {
    await f.close();
  }
});

test("Q through a spanning music bed persists exact NTSC HTML and undo restores it", async () => {
  const fixture = await timelineFixture();
  const { project } = fixture;
  const source = `<main data-composition-id="main" data-duration="10.01" data-fps="30000/1001">
  <video id="talk" src="talk.mp4" data-start="0" data-duration="3.003" data-media-start="1" data-track-index="0"></video>
  <audio id="bed" src="bed.wav" data-start="0" data-duration="6.006" data-media-start="2" data-playback-rate="2" data-track-index="1"></audio>
</main>
`;
  try {
    await writeFile(join(project.path, "index.html"), source);
    const read = async () =>
      TimelineViewSchema.parse(
        await (
          await fixture.request(`/projects/${project.id}/timeline`)
        ).json(),
      );
    const before = await read();
    const response = await fixture.request(
      `/projects/${project.id}/commands`,
      "POST",
      {
        expectedRevision: before.revision,
        label: "Ripple start to frame one",
        commands: [
          { type: "trim", clipId: "talk", edge: "start", to: 1, ripple: true },
        ],
      },
    );
    expect(response.status).toBe(200);
    const after = TimelineViewSchema.parse(await response.json());
    expect(await read()).toEqual(after);
    expect(
      after.timeline.clips.map((clip) => [
        clip.id,
        clip.start,
        clip.duration,
        clip.mediaStart,
      ]),
    ).toEqual([
      ["talk", 0, 89, 1.033367],
      ["bed", 0, 179, 2.066733],
    ]);
    expect(await readFile(join(project.path, "index.html"), "utf8"))
      .toBe(`<head><style data-cutroom-track-stacking="main">@layer cutroom-tracks{:where([data-composition-id="main"] [data-start][data-track-index="0"]:not(audio):not([data-composition-id="main"] :is([data-start],[data-composition-id],[data-composition-src]) *)){z-index:0}}</style></head>
<main data-composition-id="main" data-duration="9.976633" data-fps="30000/1001">
  <video id="talk" src="talk.mp4" data-start="0" data-duration="2.969633" data-media-start="1.033367" data-track-index="0"></video>
  <audio id="bed" src="bed.wav" data-start="0" data-duration="5.972633" data-media-start="2.066733" data-playback-rate="2" data-track-index="1"></audio>
</main>
`);
    expect(
      (await fixture.request(`/projects/${project.id}/history/undo`, "POST"))
        .status,
    ).toBe(200);
    expect(await readFile(join(project.path, "index.html"), "utf8")).toBe(
      source,
    );
    const restored = await read();
    expect(restored.timeline).toEqual(before.timeline);
    expect(restored.revision).toBe(before.revision);
    expect(restored.agentChanges).toEqual(before.agentChanges);
  } finally {
    await fixture.close();
  }
});

test("an id is spent for good: a piece named after an undone clip is refused, and redo still works", async () => {
  const fixture = await timelineFixture();
  const { project } = fixture;
  try {
    const edit = async (commands: unknown[]) => {
      const { revision } = TimelineViewSchema.parse(
        await (
          await fixture.request(`/projects/${project.id}/timeline`)
        ).json(),
      );
      return fixture.request(`/projects/${project.id}/commands`, "POST", {
        expectedRevision: revision,
        commands,
      });
    };
    const ids = async () =>
      TimelineViewSchema.parse(
        await (
          await fixture.request(`/projects/${project.id}/timeline`)
        ).json(),
      ).timeline.clips.map((clip) => clip.id);

    // Cut the rule and name its right half, then undo the cut.
    const named = await edit([
      { type: "split", at: 90, clipIds: ["rule"], ids: { rule: ["retired"] } },
    ]);
    expect(named.status).toBe(200);
    expect(await ids()).toContain("retired");
    await fixture.request(`/projects/${project.id}/history/undo`, "POST");
    expect(await ids()).not.toContain("retired");

    // The undone clip's id cannot name a piece of another clip.
    const reused = await edit([
      {
        type: "split",
        at: 200,
        clipIds: ["headline"],
        ids: { headline: ["retired"] },
      },
    ]);
    expect(reused.status).toBe(422);
    expect(await reused.json()).toMatchObject({
      code: "duplicate_id",
      error:
        "Command 1 (split): Id retired was used earlier in this project. Name the clip with an id never used before.",
    });
    const current = await edit([
      {
        type: "split",
        at: 200,
        clipIds: ["headline"],
        ids: { headline: ["rule"] },
      },
    ]);
    expect(await current.json()).toMatchObject({
      code: "duplicate_id",
      error: "Command 1 (split): A clip already has id rule.",
    });

    // Redo swaps the file back, so the original clip returns under its own id.
    const redo = await fixture.request(
      `/projects/${project.id}/history/redo`,
      "POST",
    );
    expect(redo.status).toBe(200);
    expect(await ids()).toContain("retired");
  } finally {
    await fixture.close();
  }
});

for (const protection of [{ locked: true }, { autoSelect: false }]) {
  test(`ripple delete can shorten an L-cut tail linked to an unchanged ${Object.keys(protection)[0]} picture`, async () => {
    const fixture = await timelineFixture();
    const { project } = fixture;
    const shot = `<video id="shot" src="shot.mp4" data-start="0" data-duration="3.333333" data-media-start="2" data-link="av" data-track-index="0"></video>`;
    try {
      await writeFile(
        join(project.path, "index.html"),
        `<main data-composition-id="main" data-duration="10" data-fps="30">
  ${shot}
  <audio id="tail" src="shot.mp4" data-start="0" data-duration="4" data-media-start="2" data-link="av" data-track-index="1"></audio>
  <video id="broll" src="broll.mp4" data-start="3.333333" data-duration="1.666667" data-track-index="2"></video>
</main>`,
      );
      const read = async () =>
        TimelineViewSchema.parse(
          await (
            await fixture.request(`/projects/${project.id}/timeline`)
          ).json(),
        );
      const initial = await read();
      const protectedTrack = await fixture.request(
        `/projects/${project.id}/commands`,
        "POST",
        {
          expectedRevision: initial.revision,
          commands: [{ type: "setTrack", index: 0, ...protection }],
        },
      );
      expect(protectedTrack.status).toBe(200);
      const before = await read();
      const originalFiles = await fixture.files();
      const response = await fixture.request(
        `/projects/${project.id}/commands`,
        "POST",
        {
          expectedRevision: before.revision,
          commands: [{ type: "remove", clipIds: ["broll"], ripple: true }],
        },
      );
      expect(response.status).toBe(200);
      const after = TimelineViewSchema.parse(await response.json());
      expect(after.timeline.clips).toEqual([
        before.timeline.clips[0],
        { ...before.timeline.clips[1], duration: 100 },
      ]);
      expect(await read()).toEqual(after);
      expect(
        await readFile(join(project.path, "index.html"), "utf8"),
      ).toContain(shot);
      expect(
        (await fixture.request(`/projects/${project.id}/history/undo`, "POST"))
          .status,
      ).toBe(200);
      expect(await fixture.files()).toEqual(originalFiles);
    } finally {
      await fixture.close();
    }
  });
}

test("an MCP agent reads and edits the timeline through the batch endpoint", async () => {
  const fixture = await timelineFixture();
  const seeks: string[] = [];
  const handler = createMcpHttpHandler({
    fetch: (url, init) => {
      // Frame capture needs Chromium; the seek it is asked for is what matters here.
      if (!url.includes("/thumbnail/")) return fixture.app.request(url, init);
      seeks.push(new URL(url).searchParams.get("t") ?? "");
      return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
    },
  });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  const client = new Client({
    name: "cutroom-timeline-test",
    version: "1.0.0",
  });
  const result = z.object({
    structuredContent: z.object({ result: TimelineViewSchema }),
  });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${server.port}/mcp`),
      ),
    );
    // The server measures inserted media, so agents are never asked for its length.
    const edit = (await client.listTools()).tools.find(
      (tool) => tool.name === "timeline_edit",
    );
    expect(JSON.stringify(edit?.inputSchema)).toContain("insert");
    const fields = JSON.stringify(
      await client.callTool({
        name: "timeline_commands",
        arguments: { commands: ["insert", "setTrack"] },
      }),
    );
    expect(fields).toContain("linkedAudio");
    expect(fields).toContain("solo");
    expect(fields).not.toContain("sourceDuration");
    const read = result.parse(
      await client.callTool({
        name: "timeline_read",
        arguments: { projectId: fixture.project.id },
      }),
    ).structuredContent.result;
    const editCall = {
      name: "timeline_edit",
      arguments: {
        fullTimeline: true,
        projectId: fixture.project.id,
        expectedRevision: read.revision,
        label: "Delay caption",
        commands: [{ type: "trim", clipId: "caption", edge: "start", to: 60 }],
      },
    };
    const edited = result.parse(await client.callTool(editCall))
      .structuredContent.result;
    expect(
      edited.timeline.clips.find((clip) => clip.id === "caption"),
    ).toMatchObject({ start: 60, duration: 300 });
    const [html] = await fixture.files();
    expect(html).toContain(
      `id="caption" class="clip caption" data-start="2" data-duration="10"`,
    );
    const stale = await client.callTool(editCall);
    expect(stale.isError).toBe(true);
    expect(JSON.stringify(stale.content)).toContain("409");
    const mixed = result.parse(
      await client.callTool({
        name: "timeline_edit",
        arguments: {
          fullTimeline: true,
          projectId: fixture.project.id,
          expectedRevision: edited.revision,
          label: "Set up the mix",
          commands: [
            {
              type: "setTrack",
              index: 3,
              kind: "audio",
              name: "Music",
              muted: true,
              solo: true,
            },
            { type: "setTrack", index: 0, enabled: false },
          ],
        },
      }),
    ).structuredContent.result;
    expect(mixed.timeline.tracks.at(-1)).toMatchObject({
      index: 3,
      kind: "audio",
      name: "Music",
      muted: true,
      solo: true,
    });
    expect(
      result.parse(
        await client.callTool({
          name: "timeline_read",
          arguments: { projectId: fixture.project.id },
        }),
      ).structuredContent.result,
    ).toEqual(mixed);
    await stepMcp(client, fixture.project.id);
    expect(
      result.parse(
        await client.callTool({
          name: "timeline_read",
          arguments: { projectId: fixture.project.id },
        }),
      ).structuredContent.result.timeline,
    ).toEqual(edited.timeline);
    const view = await client.callTool({
      name: "timeline_view",
      arguments: { projectId: fixture.project.id, frame: 1 },
    });
    expect(view.isError).not.toBe(true);
    expect(seeks).toEqual([String(1 / 30)]);
    const overwritten = result.parse(
      await client.callTool({
        name: "timeline_edit",
        arguments: {
          fullTimeline: true,
          projectId: fixture.project.id,
          expectedRevision: edited.revision,
          commands: [
            {
              type: "move",
              clipIds: ["caption"],
              by: -30,
              trackBy: -2,
              mode: "overwrite",
              ids: { rule: ["rule-tail"] },
            },
          ],
        },
      }),
    ).structuredContent.result;
    expect(
      overwritten.timeline.clips.map((clip) => [
        clip.id,
        clip.track,
        clip.start,
        clip.duration,
      ]),
    ).toEqual([
      ["rule", 0, 0, 30],
      ["caption", 0, 30, 300],
      ["rule-tail", 0, 330, 30],
      ["headline", 1, 0, 360],
    ]);
  } finally {
    await client.close();
    server.stop(true);
    await fixture.close();
  }
});

test("the entry document reads its live tree and a scene file its template", async () => {
  const fixture = await timelineFixture();
  const { project } = fixture;
  try {
    await writeFile(
      join(project.path, "index.html"),
      `<body><template><main data-root="true" data-composition-id="main" data-duration="4"><div id="card" class="clip" data-start="0" data-duration="1">Card</div></main></template></body>`,
    );
    const entry = await fixture.request(`/projects/${project.id}/timeline`);
    expect(entry.status).toBe(422);
    expect(await entry.json()).toMatchObject({ code: "unsupported" });
    await mkdir(join(project.path, "scenes"));
    const scene = `<template id="intro-template"><div data-composition-id="intro" data-duration="4"><div id="card" class="clip" data-start="0" data-duration="1">Card</div></div></template>`;
    await writeFile(join(project.path, "scenes", "intro.html"), scene);
    const read = TimelineViewSchema.parse(
      await (
        await fixture.request(
          `/projects/${project.id}/timeline?composition=scenes/intro.html`,
        )
      ).json(),
    );
    expect(read.timeline.clips.map((clip) => clip.id)).toEqual(["card"]);
    const moved = await fixture.request(
      `/projects/${project.id}/commands`,
      "POST",
      {
        composition: "scenes/intro.html",
        expectedRevision: read.revision,
        commands: [{ type: "move", clipIds: ["card"], by: 30 }],
      },
    );
    expect(moved.status).toBe(200);
    const written = await readFile(
      join(project.path, "scenes", "intro.html"),
      "utf8",
    );
    expect(written).toContain(
      `<template id="intro-template"><style data-cutroom-track-stacking="intro">`,
    );
    expect(
      written.replace(
        /<style data-cutroom-track-stacking[^>]*>[\s\S]*?<\/style>\n/g,
        "",
      ),
    ).toBe(
      scene
        .replace(`data-start="0"`, `data-start="1"`)
        .replace(
          `data-duration="1">Card`,
          `data-duration="1" data-track-index="0">Card`,
        )
        .replace(`data-duration="4">`, `data-duration="5">`),
    );
  } finally {
    await fixture.close();
  }
});

test("an edit cannot use the revision of a duplicate timeline or another project's identical copy", async () => {
  const { store, project, request, close } = await timelineFixture();
  try {
    const base = `/projects/${project.id}`;
    const other = await store.create({ name: "Alternate project" });
    await copyFile(
      join(project.path, "index.html"),
      join(other.path, "index.html"),
    );
    await request(`${base}/timelines/duplicate`, "POST", { name: "Alternate" });
    const read = async (path: string) =>
      TimelineViewSchema.parse(await (await request(path)).json());
    const original = await read(`${base}/timeline`);
    const alternate = await read(`${base}/timeline?composition=Alternate.html`);
    const otherBase = `/projects/${other.id}`;
    const remove = (
      path: string,
      expectedRevision: string,
      composition?: string,
    ) =>
      request(`${path}/commands`, "POST", {
        composition,
        expectedRevision,
        commands: [{ type: "remove", clipIds: ["caption"] }],
      });

    // Forgetting composition defaults to index.html, where the same clip still exists.
    expect((await remove(base, alternate.revision)).status).toBe(409);
    expect((await remove(otherBase, original.revision)).status).toBe(409);
    expect(
      (await remove(base, alternate.revision, alternate.composition)).status,
    ).toBe(200);
    for (const path of [base, otherBase])
      expect(
        (await read(`${path}/timeline`)).timeline.clips.map((clip) => clip.id),
      ).toContain("caption");
  } finally {
    await close();
  }
});

test("./index.html, /index.html, and index.html are one composition with one revision", async () => {
  const fixture = await timelineFixture();
  try {
    const read = async (path: string) => {
      const response = await fixture.request(
        `/projects/${fixture.project.id}/timeline?composition=${encodeURIComponent(path)}`,
      );
      return TimelineViewSchema.parse(await response.json());
    };
    const dotted = await read("./index.html");
    expect(dotted.composition).toBe("index.html");
    const edited = await fixture.request(
      `/projects/${fixture.project.id}/commands`,
      "POST",
      {
        composition: "./index.html",
        expectedRevision: dotted.revision,
        commands: [{ type: "setTrack", index: 0, name: "Rule" }],
      },
    );
    expect(edited.status).toBe(200);
    const plain = await read("index.html");
    expect(plain.revision).toBe(
      TimelineViewSchema.parse(await edited.json()).revision,
    );
    expect((await read("/index.html")).revision).toBe(plain.revision);
    expect(plain.timeline.tracks[0]?.name).toBe("Rule");
  } finally {
    await fixture.close();
  }
});

test.skipIf(!Bun.which("ffprobe"))(
  "a file ffprobe cannot read is probed once per version, not on every read",
  async () => {
    const fixture = await timelineFixture();
    const configured = process.env.HYPERFRAMES_FFPROBE_PATH;
    try {
      const { path } = fixture.project;
      const calls = join(path, "probe-calls.txt");
      const counting = join(path, "counting-ffprobe");
      await writeFile(
        counting,
        `#!/bin/sh\necho call >> "${calls}"\nexec "${Bun.which("ffprobe")}" "$@"\n`,
        { mode: 0o755 },
      );
      await writeFile(join(path, "broken.wav"), "not audio");
      await writeFile(
        join(path, "index.html"),
        `<main data-composition-id="main" data-duration="4"><audio id="bed" src="broken.wav" data-start="0" data-duration="1" data-track-index="0"></audio></main>`,
      );
      process.env.HYPERFRAMES_FFPROBE_PATH = counting;
      for (let read = 0; read < 3; read++)
        expect(
          (await fixture.request(`/projects/${fixture.project.id}/timeline`))
            .status,
        ).toBe(200);
      expect((await readFile(calls, "utf8")).trim().split("\n")).toHaveLength(
        1,
      );
    } finally {
      if (configured === undefined) delete process.env.HYPERFRAMES_FFPROBE_PATH;
      else process.env.HYPERFRAMES_FFPROBE_PATH = configured;
      await fixture.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "media without data-duration is measured with ffprobe",
  async () => {
    const fixture = await timelineFixture();
    try {
      const { path } = fixture.project;
      const made = Bun.spawnSync(
        [
          "ffmpeg",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "anullsrc=r=8000:cl=mono",
          "-t",
          "2",
          join(path, "bed.wav"),
        ],
        { stderr: "pipe" },
      );
      expect(made.exitCode).toBe(0);
      await writeFile(
        join(path, "index.html"),
        `<main data-composition-id="main" data-duration="4"><audio id="bed" src="bed.wav" data-start="1" data-track-index="0"></audio></main>`,
      );
      const read = (etag?: string) =>
        fixture.app.request(
          `/api/cutroom/projects/${fixture.project.id}/timeline`,
          {
            headers: etag ? { "if-none-match": etag } : {},
          },
        );
      // Measuring while ffprobe is unavailable must not be remembered once it is back.
      const configured = process.env.HYPERFRAMES_FFPROBE_PATH;
      process.env.HYPERFRAMES_FFPROBE_PATH = join(path, "missing-ffprobe");
      let unmeasuredTag: string;
      try {
        const first = await read();
        unmeasuredTag = first.headers.get("etag")!;
        const unmeasured = TimelineViewSchema.parse(await first.json());
        expect(unmeasured.timeline.clips[0]).toMatchObject({
          id: "bed",
          duration: 90,
          sourceDuration: null,
        });
      } finally {
        if (configured === undefined)
          delete process.env.HYPERFRAMES_FFPROBE_PATH;
        else process.env.HYPERFRAMES_FFPROBE_PATH = configured;
      }
      // The file and timeline revision have not changed. Their measured duration has.
      const measured = await read(unmeasuredTag);
      expect(measured.status).toBe(200);
      const { timeline } = TimelineViewSchema.parse(await measured.json());
      expect(timeline.clips[0]).toMatchObject({
        id: "bed",
        start: 30,
        duration: 60,
        sourceDuration: 2,
      });
      const tag = measured.headers.get("etag");
      expect(tag).not.toBe(unmeasuredTag);
      const repeated = await read(`${unmeasuredTag}, ${tag}`);
      expect(repeated.status).toBe(304);
      expect(await repeated.text()).toBe("");
    } finally {
      await fixture.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "timeline reads never measure HLS playlists that reference outside files or network media",
  async () => {
    const fixture = await timelineFixture();
    let networkReads = 0;
    const outside = join(fixture.directory, "outside.ts");
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        networkReads++;
        return new Response(Bun.file(outside));
      },
    });
    try {
      const made = Bun.spawnSync(
        [
          "ffmpeg",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:sample_rate=44100",
          "-t",
          "1",
          "-c:a",
          "aac",
          "-f",
          "mpegts",
          outside,
        ],
        { stderr: "pipe" },
      );
      expect(made.exitCode).toBe(0);
      for (const [name, segment] of [
        ["escape.m3u8", outside],
        ["disguised.mp4", outside],
        ["network.m3u8", `http://127.0.0.1:${server.port}/outside.ts`],
      ]) {
        await writeFile(
          join(fixture.project.path, name),
          `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:1,\n${segment}\n#EXT-X-ENDLIST\n`,
        );
        await writeFile(
          join(fixture.project.path, "index.html"),
          `<main data-composition-id="main" data-duration="4"><audio id="bed" src="${name}" data-start="0" data-track-index="0"></audio></main>`,
        );
        const response = await fixture.request(
          `/projects/${fixture.project.id}/timeline`,
        );
        // Never measured, the clip stands in as offline.
        const { timeline } = TimelineViewSchema.parse(await response.json());
        expect(timeline.clips[0]?.sourceDuration, name).toBeNull();
      }
      expect(networkReads).toBe(0);
    } finally {
      server.stop(true);
      await fixture.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "a ripple extension over B-roll cut at the edit for its dissolve lands at every length",
  async () => {
    const fixture = await projectFixture();
    fixture.app.route(
      "/api/cutroom",
      createTimelineRoutes(fixture.store, fixture.review),
    );
    try {
      const project = await fixture.store.create({ name: "Dissolve" });
      const make = (name: string, seconds: number, sound: boolean) => {
        const picture = [
          "-f",
          "lavfi",
          "-i",
          `color=c=gray:s=32x18:r=30:d=${seconds}`,
        ];
        const tone = [
          "-f",
          "lavfi",
          "-i",
          `sine=frequency=440:duration=${seconds}`,
        ];
        const made = Bun.spawnSync(
          [
            "ffmpeg",
            "-v",
            "error",
            ...picture,
            ...(sound ? tone : []),
            "-shortest",
            join(project.path, name),
          ],
          { stderr: "pipe" },
        );
        expect(made.stderr.toString()).toBe("");
      };
      make("broll.mp4", 6, true);
      make("head.mp4", 20, false);
      // B-roll and its sound, linked, under a talking head; the B-roll dissolves into the next shot.
      const html = `<main data-composition-id="main" data-width="32" data-height="18" data-fps="30" data-duration="12"><video id="head" src="head.mp4" muted data-start="0" data-duration="${100 / 30}" data-track-index="0"></video><video id="later" src="head.mp4" muted data-start="${100 / 30}" data-duration="3" data-media-start="10" data-track-index="0"></video><video id="bv" src="broll.mp4" muted data-start="0" data-duration="5" data-media-start="0.5" data-link="b" data-track-index="1"></video><video id="nx" src="head.mp4" muted data-start="5" data-duration="2" data-media-start="15" data-track-index="1"></video><audio id="ba" src="broll.mp4" data-start="0" data-duration="5" data-media-start="0.5" data-link="b" data-track-index="2"></audio></main>`;
      const api = `/projects/${project.id}`;
      const read = async () =>
        TimelineViewSchema.parse(
          await (await fixture.request(`${api}/timeline`)).json(),
        );
      const edit = async (command: CommandInput) => {
        const response = await fixture.request(`${api}/commands`, "POST", {
          expectedRevision: (await read()).revision,
          commands: [command],
        });
        expect(response.status, await response.clone().text()).toBe(200);
      };
      for (const added of [77, 92]) {
        await writeFile(join(project.path, "index.html"), html);
        await edit({
          type: "setTransition",
          from: "bv",
          to: "nx",
          transition: { duration: 10 },
        });
        await edit({
          type: "trim",
          clipId: "head",
          edge: "end",
          to: 100 + added,
          ripple: true,
        });
        const { clips } = (await read()).timeline;
        const spans = (track: number) =>
          clips
            .filter((clip) => clip.track === track)
            .map((clip) => [clip.start, clip.duration]);
        // The picture's piece before its dissolve and its sound move together.
        expect(spans(2)).toEqual([
          [0, 100],
          [100 + added, 50],
        ]);
        expect(spans(1).slice(0, 2)).toEqual(spans(2));
      }
    } finally {
      await fixture.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "a slower speed over linked B-roll cut at the edit for its dissolve lands cleanly and undoes",
  async () => {
    const fixture = await projectFixture();
    fixture.app.route(
      "/api/cutroom",
      createTimelineRoutes(fixture.store, fixture.review),
    );
    try {
      const project = await fixture.store.create({ name: "Speed Dissolve" });
      const make = (name: string, seconds: number, sound: boolean) => {
        const picture = [
          "-f",
          "lavfi",
          "-i",
          `color=c=gray:s=32x18:r=30:d=${seconds}`,
        ];
        const tone = [
          "-f",
          "lavfi",
          "-i",
          `sine=frequency=440:duration=${seconds}`,
        ];
        const made = Bun.spawnSync(
          [
            "ffmpeg",
            "-v",
            "error",
            ...picture,
            ...(sound ? tone : []),
            "-shortest",
            join(project.path, name),
          ],
          { stderr: "pipe" },
        );
        expect(made.stderr.toString()).toBe("");
      };
      make("broll.mp4", 6, true);
      make("head.mp4", 20, false);
      const html = `<main data-composition-id="main" data-width="32" data-height="18" data-fps="30" data-duration="12"><video id="head" src="head.mp4" muted data-start="0" data-duration="${100 / 30}" data-track-index="0"></video><video id="later" src="head.mp4" muted data-start="${100 / 30}" data-duration="3" data-media-start="10" data-track-index="0"></video><video id="bv" src="broll.mp4" muted data-start="0" data-duration="5" data-media-start="0.5" data-link="b" data-track-index="1"></video><video id="nx" src="head.mp4" muted data-start="5" data-duration="2" data-media-start="15" data-track-index="1"></video><audio id="ba" src="broll.mp4" data-start="0" data-duration="5" data-media-start="0.5" data-link="b" data-track-index="2"></audio></main>`;
      const api = `/projects/${project.id}`;
      const read = async () =>
        TimelineViewSchema.parse(
          await (await fixture.request(`${api}/timeline`)).json(),
        );
      const edit = async (command: CommandInput) => {
        const response = await fixture.request(`${api}/commands`, "POST", {
          expectedRevision: (await read()).revision,
          commands: [command],
        });
        expect(response.status, await response.clone().text()).toBe(200);
      };
      for (const speed of [0.6, 0.5]) {
        await writeFile(join(project.path, "index.html"), html);
        await edit({
          type: "setTransition",
          from: "bv",
          to: "nx",
          transition: { duration: 10 },
        });
        const before = await read();
        await edit({
          type: "setSpeed",
          clipId: "head",
          speed,
        });
        const after = await read();
        const headEnd = after.timeline.clips.find(
          (clip) => clip.id === "head",
        )!.duration;
        const added = headEnd - 100;
        const spans = (track: number) =>
          after.timeline.clips
            .filter((clip) => clip.track === track)
            .map((clip) => [clip.start, clip.duration]);
        expect(spans(2)).toEqual([
          [0, 100],
          [100 + added, 50],
        ]);
        expect(spans(1).slice(0, 2)).toEqual(spans(2));
        await fixture.request(`${api}/history/undo`, "POST", {});
        expect((await read()).timeline).toEqual(before.timeline);
      }
    } finally {
      await fixture.close();
    }
  },
);

test("lengthening speed changes and ripple trims keep pieces with different authored HTML separate", async () => {
  const fixture = await projectFixture();
  fixture.app.route(
    "/api/cutroom",
    createTimelineRoutes(fixture.store, fixture.review),
  );
  try {
    const project = await fixture.store.create({ name: "Rejoin HTML" });
    const html = `<main data-composition-id="main" data-width="32" data-height="18" data-fps="30" data-duration="6"><video id="head" src="head.mp4" muted data-start="0" data-duration="1" data-track-index="0"></video><video id="left" src="broll.mp4" muted class="plain" data-start="0" data-duration="1" data-media-start="0" data-track-index="1"></video><video id="right" src="broll.mp4" muted class="callout" data-note="keep" data-start="1" data-duration="1" data-media-start="2" data-track-index="1"></video></main>`;
    const api = `/projects/${project.id}`;
    const read = async () =>
      TimelineViewSchema.parse(
        await (await fixture.request(`${api}/timeline`)).json(),
      );
    for (const command of [
      { type: "setSpeed", clipId: "head", speed: 0.5 },
      { type: "trim", clipId: "head", edge: "end", to: 60, ripple: true },
    ] satisfies CommandInput[]) {
      await writeFile(join(project.path, "index.html"), html);
      const response = await fixture.request(`${api}/commands`, "POST", {
        expectedRevision: (await read()).revision,
        commands: [command],
      });
      expect(response.status, await response.clone().text()).toBe(200);
      const after = await read();
      expect(
        after.timeline.clips
          .filter((clip) => clip.track === 1)
          .map((clip) => [clip.id, clip.start, clip.duration]),
      ).toEqual([
        ["left", 0, 30],
        ["right", 60, 30],
      ]);
      const saved = await readFile(join(project.path, "index.html"), "utf8");
      expect(saved).toContain('id="right"');
      expect(saved).toContain('class="callout"');
      expect(saved).toContain('data-note="keep"');
    }

    // Stylesheet targeting #left or using :nth-child must not let an automatic rejoin change styling.
    for (const style of [
      "<style>#left{outline:4px solid red}</style>",
      "<style>video:nth-child(2){opacity:0.5}</style>",
    ]) {
      await writeFile(
        join(project.path, "index.html"),
        `<!doctype html><html><head>${style}</head><body><main data-composition-id="main" data-width="32" data-height="18" data-fps="30" data-duration="6"><video id="head" src="head.mp4" muted data-start="0" data-duration="1" data-track-index="0"></video><video id="left" src="broll.mp4" muted data-start="0" data-duration="1" data-media-start="0" data-track-index="1"></video><video id="right" src="broll.mp4" muted data-start="1" data-duration="1" data-media-start="2" data-track-index="1"></video></main></body></html>`,
      );
      const response = await fixture.request(`${api}/commands`, "POST", {
        expectedRevision: (await read()).revision,
        commands: [{ type: "setSpeed", clipId: "head", speed: 0.5 }],
      });
      expect(response.status, await response.clone().text()).toBe(200);
      expect(
        (await read()).timeline.clips
          .filter((clip) => clip.track === 1)
          .map((clip) => [clip.id, clip.start, clip.duration]),
      ).toEqual([
        ["left", 0, 30],
        ["right", 60, 30],
      ]);
    }

    // Same-batch paste of differently authored HTML followed by slow-down must not absorb the pasted clip.
    await writeFile(
      join(project.path, "index.html"),
      `<main data-composition-id="main" data-width="32" data-height="18" data-fps="30" data-duration="6"><video id="head" src="head.mp4" muted data-start="0" data-duration="1" data-track-index="0"></video><video id="left" src="broll.mp4" muted class="plain" data-start="0" data-duration="1" data-media-start="0" data-track-index="1"></video><video id="donor" src="broll.mp4" muted class="callout" data-note="pasted" data-start="4" data-duration="1" data-media-start="2" data-track-index="1"></video></main>`,
    );
    const copied = await fixture.request(`${api}/timeline/copy`, "POST", {
      expectedRevision: (await read()).revision,
      clipIds: ["donor"],
    });
    expect(copied.status, await copied.clone().text()).toBe(200);
    const { id: clipboardId } = (await copied.json()) as { id: string };
    const batch = await fixture.request(`${api}/commands`, "POST", {
      expectedRevision: (await read()).revision,
      commands: [
        {
          type: "paste",
          clipboardId,
          at: 30,
          mode: "overwrite",
          ids: { donor: ["pasted"] },
        },
        { type: "setSpeed", clipId: "head", speed: 0.5 },
      ],
    });
    expect(batch.status, await batch.clone().text()).toBe(200);
    expect(
      (await read()).timeline.clips
        .filter((clip) => clip.track === 1 && clip.id !== "donor")
        .map((clip) => [clip.id, clip.start, clip.duration]),
    ).toEqual([
      ["left", 0, 30],
      ["pasted", 60, 30],
    ]);
    const batchHtml = await readFile(join(project.path, "index.html"), "utf8");
    expect(batchHtml).toContain('id="pasted"');
    expect(batchHtml).toContain('class="callout"');
    expect(batchHtml).toContain('data-note="pasted"');

    // Positive control: a same-batch split (copyOf left) and slow-back-down still rejoins cleanly.
    await writeFile(
      join(project.path, "index.html"),
      `<main data-composition-id="main" data-width="32" data-height="18" data-fps="30" data-duration="6"><video id="head" src="head.mp4" muted data-start="0" data-duration="2" data-track-index="0"></video><video id="bed" src="broll.mp4" muted class="plain" data-start="0" data-duration="4" data-media-start="0" data-track-index="1"></video></main>`,
    );
    const roundTrip = await fixture.request(`${api}/commands`, "POST", {
      expectedRevision: (await read()).revision,
      commands: [
        { type: "setSpeed", clipId: "head", speed: 2 },
        { type: "setSpeed", clipId: "head", speed: 1 },
      ],
    });
    expect(roundTrip.status, await roundTrip.clone().text()).toBe(200);
    expect(
      (await read()).timeline.clips
        .filter((clip) => clip.track === 1)
        .map((clip) => [clip.id, clip.start, clip.duration]),
    ).toEqual([["bed", 0, 120]]);
  } finally {
    await fixture.close();
  }
});

test("a scene edit declares the entry layer in the same undo step", async () => {
  const fixture = await timelineFixture();
  const { project } = fixture;
  try {
    const entry = await readFile(join(project.path, "index.html"), "utf8");
    const scene = `<template><div data-composition-id="scene" data-duration="2"><div id="box" class="clip" data-start="0" data-duration="1" data-track-index="1">Box</div></div></template>`;
    await writeFile(join(project.path, "scene.html"), scene);
    const read = TimelineViewSchema.parse(
      await (
        await fixture.request(
          `/projects/${project.id}/timeline?composition=scene.html`,
        )
      ).json(),
    );
    const edited = await fixture.request(
      `/projects/${project.id}/commands`,
      "POST",
      {
        composition: "scene.html",
        expectedRevision: read.revision,
        commands: [{ type: "trim", clipId: "box", edge: "end", to: 60 }],
      },
    );
    expect(edited.status).toBe(200);
    expect(await readFile(join(project.path, "index.html"), "utf8")).toContain(
      `<head><style data-cutroom-track-layer>@layer cutroom-tracks;</style>`,
    );
    expect(await readFile(join(project.path, "scene.html"), "utf8")).toContain(
      `<template><style data-cutroom-track-stacking="scene">`,
    );
    expect(
      (await fixture.request(`/projects/${project.id}/history/undo`, "POST"))
        .status,
    ).toBe(200);
    expect(await readFile(join(project.path, "index.html"), "utf8")).toBe(
      entry,
    );
    expect(await readFile(join(project.path, "scene.html"), "utf8")).toBe(
      scene,
    );
  } finally {
    await fixture.close();
  }
});

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "an agent can insert a file and a scene without measuring them first",
  async () => {
    const fixture = await timelineFixture();
    const { path, id } = fixture.project;
    const made = Bun.spawnSync([
      "ffmpeg",
      ...["-v", "error", "-f", "lavfi", "-i", "color=c=gray:s=64x36:r=30:d=2"],
      join(path, "shot.mp4"),
    ]);
    expect(made.exitCode).toBe(0);
    await writeFile(
      join(path, "card.html"),
      `<main data-composition-id="card" data-width="1920" data-height="1080" data-duration="1.5"><p id="line" class="clip" data-start="0" data-duration="1.5" data-track-index="0">Card</p></main>`,
    );
    const { revision } = TimelineViewSchema.parse(
      await (await fixture.request(`/projects/${id}/timeline`)).json(),
    );
    const response = await fixture.request(`/projects/${id}/commands`, "POST", {
      expectedRevision: revision,
      commands: [
        {
          type: "insert",
          track: 8,
          at: 0,
          clip: { id: "shot", kind: "video", src: "shot.mp4", mediaStart: 0.5 },
        },
        {
          type: "insert",
          track: 9,
          at: 0,
          clip: { id: "card", kind: "composition", src: "card.html" },
        },
      ],
    });
    expect(response.status).toBe(200);
    const { timeline, notices } = TimelineViewSchema.parse(
      await response.json(),
    );
    const length = (clipId: string) =>
      timeline.clips.find((clip) => clip.id === clipId)?.duration;
    expect([length("shot"), length("card")]).toEqual([45, 45]);
    expect(notices).toEqual([
      "shot.mp4 was given no duration and takes 45 frames, the rest of the file from mediaStart.",
      "card.html was given no duration and takes 45 frames, its own length.",
    ]);
  },
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "an unmarked video insert takes the same pictures as Source and leaves the full audio available",
  async () => {
    const fixture = await timelineFixture();
    const { path, id } = fixture.project;
    try {
      const src = "camera.mp4";
      const made = Bun.spawnSync([
        "ffmpeg",
        "-v",
        "error",
        ...["-itsoffset", "0.5", "-f", "lavfi", "-i", "color=s=64x36:r=30:d=2"],
        ...["-f", "lavfi", "-i", "sine=d=4:r=48000"],
        ...["-fps_mode", "passthrough", "-c:v", "libx264", "-c:a", "aac"],
        join(path, src),
        ...["-map", "0:v", "-fps_mode", "passthrough", "-c:v", "libx264"],
        join(path, "late.mp4"),
      ]);
      expect(made.exitCode, made.stderr.toString()).toBe(0);
      const root = `/projects/${id}`;
      const { revision } = TimelineViewSchema.parse(
        await (await fixture.request(root + "/timeline")).json(),
      );
      const insert = { type: "insert", track: 8 };
      const video = { kind: "video", src };
      const response = await fixture.request(root + "/commands", "POST", {
        expectedRevision: revision,
        commands: [
          { ...insert, at: 0, clip: { ...video, id: "camera" } },
          {
            ...insert,
            at: 60,
            clip: { ...video, id: "trimmed", mediaStart: 1 },
          },
          {
            ...insert,
            at: 105,
            clip: {
              ...video,
              id: "explicit",
              mediaStart: 0,
              duration: 90,
              muted: true,
            },
          },
          {
            ...insert,
            track: 10,
            at: 0,
            clip: { id: "full", kind: "audio", src },
          },
          {
            ...insert,
            at: 195,
            clip: { ...video, id: "late", src: "late.mp4" },
          },
        ],
      });
      const body: unknown = await response.json();
      expect(response.ok, JSON.stringify(body)).toBe(true);
      const { timeline } = TimelineViewSchema.parse(body);
      const clips = timeline.clips.filter((clip) => clip.src === src);
      expect(clips.filter((c) => c.link === "camera")).toMatchObject([
        { mediaStart: 0.5, duration: 60 },
        { mediaStart: 0.5, duration: 60 },
      ]);
      expect(clips.find((c) => c.id === "trimmed")).toMatchObject({
        mediaStart: 1,
        duration: 45,
      });
      expect(clips.find((c) => c.id === "explicit")).toMatchObject({
        mediaStart: 0,
        duration: 90,
      });
      expect(clips.find((c) => c.id === "full")).toMatchObject({
        mediaStart: 0,
        duration: 120,
      });
      expect(timeline.clips.find((c) => c.id === "late")).toMatchObject({
        mediaStart: 0.5,
        duration: 60,
        sourceDuration: 2.5,
      });
      expect(
        await (
          await fixture.request(root + "/source-marks?path=" + src)
        ).json(),
      ).toMatchObject({
        in: null,
        out: null,
        identity: { duration: 4 },
        videoRange: { in: 0.5, out: 2.5 },
      });
    } finally {
      await fixture.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "inserting a delayed M4A after its opening silence keeps the whole recording",
  async () => {
    const fixture = await timelineFixture();
    const { path, id } = fixture.project;
    try {
      const src = "mic.m4a";
      const made = Bun.spawnSync([
        "ffmpeg",
        ...["-v", "error", "-itsoffset", "0.5", "-f", "lavfi"],
        ...["-i", "sine=d=2:r=48000", "-c:a", "alac", join(path, src)],
      ]);
      expect(made.exitCode, made.stderr.toString()).toBe(0);
      const root = `/projects/${id}`;
      // Marks saved when this same file reported only its recorded length.
      const size = Bun.file(join(path, src)).size;
      await projectViews.saveSource(fixture.project, src, {
        identity: { size, duration: 2 },
        in: 0.5,
        out: 1.5,
      });
      expect(
        await (
          await fixture.request(root + "/source-marks?path=" + src)
        ).json(),
      ).toEqual({
        identity: { size, duration: 2.5 },
        in: 0.5,
        out: 1.5,
      });
      const { revision } = TimelineViewSchema.parse(
        await (await fixture.request(root + "/timeline")).json(),
      );
      const response = await fixture.request(root + "/commands", "POST", {
        expectedRevision: revision,
        commands: [
          {
            type: "insert",
            at: 0,
            track: 8,
            clip: { id: "mic", kind: "audio", src, mediaStart: 0.5 },
          },
        ],
      });
      const { timeline } = TimelineViewSchema.parse(await response.json());
      expect(timeline.clips.find((clip) => clip.id === "mic")).toMatchObject({
        mediaStart: 0.5,
        duration: 60,
        sourceDuration: 2.5,
      });
    } finally {
      await fixture.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "ordinary MCP video inserts create linked audio by default, with exact readback and one undo step",
  async () => {
    const fixture = await timelineFixture();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: createMcpHttpHandler({
        fetch: (url, init) => fixture.app.request(url, init),
      }),
    });
    const client = new Client({
      name: "cutroom-insert-test",
      version: "1.0.0",
    });
    const result = z.object({
      structuredContent: z.object({ result: TimelineViewSchema }),
    });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${server.port}/mcp`),
        ),
      );
      const original = await fixture.files();
      const { path, id } = fixture.project;
      const picture = ["-f", "lavfi", "-i", "color=c=gray:s=64x36:r=10:d=1"];
      const tone = ["-f", "lavfi", "-i", "sine=frequency=440:duration=1"];
      for (const [name, inputs] of [
        ["silent.mp4", picture],
        ["sound.mp4", [...picture, ...tone]],
      ] as const) {
        const made = Bun.spawnSync(
          ["ffmpeg", "-v", "error", ...inputs, "-shortest", join(path, name)],
          { stderr: "pipe" },
        );
        expect(made.stderr.toString()).toBe("");
      }
      const voice = Bun.spawnSync(
        ["ffmpeg", "-v", "error", ...tone, join(path, "voice.wav")],
        { stderr: "pipe" },
      );
      expect(voice.exitCode).toBe(0);
      const { revision } = result.parse(
        await client.callTool({
          name: "timeline_read",
          arguments: { projectId: id },
        }),
      ).structuredContent.result;
      const insert = (src: string, at: number) => ({
        type: "insert",
        track: 5,
        at,
        clip: { id: src.replace(".mp4", ""), kind: "video", src, duration: 10 },
      });
      const edited = result.parse(
        await client.callTool({
          name: "timeline_edit",
          arguments: {
            fullTimeline: true,
            projectId: id,
            expectedRevision: revision,
            commands: [
              {
                type: "setTrack",
                index: 4,
                kind: "audio",
                name: "Voice",
                solo: true,
              },
              {
                type: "insert",
                track: 4,
                at: 0,
                clip: {
                  id: "voice",
                  kind: "audio",
                  src: "voice.wav",
                  duration: 30,
                },
              },
              insert("silent.mp4", 0),
              insert("sound.mp4", 10),
            ],
          },
        }),
      ).structuredContent.result;
      const { timeline } = edited;
      const sounding = (clipId: string) =>
        timeline.clips.find((clip) => clip.id === clipId)?.hasAudio;
      expect(sounding("silent")).toBe(false);
      expect(sounding("sound")).toBe(false);
      expect(
        timeline.clips.find((clip) => clip.id === "silent")?.link,
      ).toBeNull();
      const pair = timeline.clips.filter((clip) => clip.src === "sound.mp4");
      expect(pair).toHaveLength(2);
      expect(pair.map((clip) => [clip.kind, clip.hasAudio, clip.link])).toEqual(
        [
          ["video", false, "sound"],
          ["audio", true, "sound"],
        ],
      );
      expect(pair[1]).toMatchObject({
        start: 10,
        duration: 10,
        sourceDuration: 1,
      });
      expect(
        result.parse(
          await client.callTool({
            name: "timeline_read",
            arguments: { projectId: id },
          }),
        ).structuredContent.result,
      ).toEqual(edited);
      const [html] = await fixture.files();
      expect(html).toMatch(/<video id="silent"[^>]*data-has-audio="false"/);
      expect(html).toMatch(/<video id="sound"[^>]*muted/);
      expect(pair[1]?.track).not.toBe(4);
      expect(html).toMatch(/<audio[^>]*src="sound.mp4"[^>]*data-hidden/);
      await stepMcp(client, id);
      expect(await fixture.files()).toEqual(original);
    } finally {
      await client.close();
      server.stop(true);
      await fixture.close();
    }
  },
);

test("MCP gain, authored fades and automation read back exactly and undo in one step", async () => {
  const fixture = await timelineFixture();
  const { project } = fixture;
  await writeFile(
    join(project.path, "index.html"),
    `<main data-composition-id="main" data-duration="10" data-fps="30"><audio id="music" src="music.wav" data-start="0" data-duration="10" data-automation='{"version":1,"lanes":[{"target":"volume","points":[{"t":0,"v":1},{"t":10,"v":0}]},{"target":"fx.n1.gain","points":[{"t":0,"v":0}]}]}'></audio></main>`,
  );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: createMcpHttpHandler({
      fetch: (url, init) => fixture.app.request(url, init),
    }),
  });
  const client = new Client({ name: "mix-test", version: "1" });
  // Agents read automation as points, so a clip is checked field by field rather than by TimelineSchema.
  const result = z.object({
    structuredContent: z.object({
      result: z.looseObject({
        revision: z.string(),
        timeline: z.looseObject({ clips: z.array(z.looseObject({})) }),
      }),
    }),
  });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${server.port}/mcp`),
      ),
    );
    const read = async () =>
      result.parse(
        await client.callTool({
          name: "timeline_read",
          arguments: { projectId: project.id },
        }),
      ).structuredContent.result;
    const edit = async (commands: unknown[]) =>
      result.parse(
        await client.callTool({
          name: "timeline_edit",
          arguments: {
            fullTimeline: true,
            projectId: project.id,
            expectedRevision: (await read()).revision,
            commands,
          },
        }),
      ).structuredContent.result;
    const initial = await read();
    const originalFiles = await fixture.files();
    // Seconds read as frames at 30 fps; the effect lane is named, not listed.
    expect(initial.timeline.clips[0]?.automation).toEqual({
      volume: [
        { frame: 0, gain: 1 },
        { frame: 300, gain: 0 },
      ],
      lanes: ["fx.n1.gain"],
    });
    const pointed = await edit([
      {
        type: "setClip",
        clipId: "music",
        automation: {
          volume: [
            { frame: 90, gain: 0.25 },
            { frame: 30, gain: 1 },
          ],
        },
      },
    ]);
    // Points are sorted, and the effect lane survives a new volume envelope.
    expect(pointed.timeline.clips[0]?.automation).toEqual({
      volume: [
        { frame: 30, gain: 1 },
        { frame: 90, gain: 0.25 },
      ],
      lanes: ["fx.n1.gain"],
    });
    expect(
      parseAutomation(
        /data-automation='([^']*)'/.exec(
          await readFile(join(project.path, "index.html"), "utf8"),
        )![1]!,
      ).lanes.find((lane) => lane.target === "volume")?.points,
    ).toEqual([
      { t: 1, v: 1 },
      { t: 3, v: 0.25 },
    ]);
    await stepMcp(client, project.id);
    expect((await read()).timeline).toEqual(initial.timeline);
    const gain = 10 ** (-12 / 20);
    const changed = await edit([
      {
        type: "setClip",
        clipId: "music",
        volume: gain,
        automation: null,
        fadeIn: 1,
        fadeOut: 120,
      },
      { type: "trim", clipId: "music", edge: "end", to: 60 },
    ]);
    expect(changed.timeline.clips[0]).toMatchObject({
      volume: gain,
      automation: null,
      duration: 60,
      fadeIn: 1,
      fadeOut: 120,
    });
    expect((await read()).timeline).toEqual(changed.timeline);
    await stepMcp(client, project.id);
    expect((await read()).timeline).toEqual(initial.timeline);
    expect(await fixture.files()).toEqual(originalFiles);
    await stepMcp(client, project.id, "redo");
    expect((await read()).timeline).toEqual(changed.timeline);
  } finally {
    await client.close();
    server.stop(true);
    await fixture.close();
  }
});

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "MCP keeps place as the default and routes explicit V2 overwrite to A2, preserving V1/A1",
  async () => {
    const fixture = await timelineFixture();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: createMcpHttpHandler({
        fetch: (url, init) => fixture.app.request(url, init),
      }),
    });
    const client = new Client({ name: "two-pair-overwrite", version: "1.0.0" });
    const result = z.object({
      structuredContent: z.object({ result: TimelineViewSchema }),
    });
    const { id, path } = fixture.project;
    const read = async () =>
      result.parse(
        await client.callTool({
          name: "timeline_read",
          arguments: { projectId: id },
        }),
      ).structuredContent.result;
    try {
      const media = Bun.spawnSync(
        [
          "ffmpeg",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "color=c=blue:s=64x36:r=30:d=1",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:duration=1",
          "-shortest",
          join(path, "sound.mp4"),
        ],
        { stderr: "pipe" },
      );
      expect(media.exitCode).toBe(0);
      const index = join(path, "index.html");
      await writeFile(
        index,
        (await readFile(index, "utf8")).replace(
          /<main[^>]*>[\s\S]*<\/main>/,
          `<main id="main" data-composition-id="main" data-fps="30" data-duration="1">
<video id="background" src="sound.mp4" data-start="0" data-duration="1" data-track-index="0" data-link="background" muted></video>
<video id="interview" src="sound.mp4" data-start="0" data-duration="1" data-track-index="1" data-link="interview" muted></video>
<audio id="background-sound" src="sound.mp4" data-start="0" data-duration="1" data-track-index="2" data-link="background"></audio>
<audio id="dialogue" src="sound.mp4" data-start="0" data-duration="1" data-track-index="3" data-link="interview"></audio></main>`,
        ),
      );
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${server.port}/mcp`),
        ),
      );
      const before = await fixture.files();
      const initial = await read();
      const insert = {
        type: "insert",
        track: 1,
        at: 10,
        clip: { id: "b-roll", kind: "video", src: "sound.mp4", duration: 10 },
        linkedAudio: { id: "b-roll-sound" },
      };
      const refused = await client.callTool({
        name: "timeline_edit",
        arguments: {
          fullTimeline: true,
          projectId: id,
          expectedRevision: initial.revision,
          commands: [insert],
        },
      });
      expect(refused.isError).toBe(true);
      expect(await read()).toEqual(initial);
      expect(await fixture.files()).toEqual(before);
      const edited = result.parse(
        await client.callTool({
          name: "timeline_edit",
          arguments: {
            fullTimeline: true,
            projectId: id,
            expectedRevision: initial.revision,
            commands: [{ ...insert, mode: "overwrite" }],
          },
        }),
      ).structuredContent.result;
      expect(edited.timeline.tracks).toEqual(initial.timeline.tracks);
      expect(
        edited.timeline.clips.filter((c) => c.track === 0 || c.track === 2),
      ).toEqual(
        initial.timeline.clips.filter((c) => c.track === 0 || c.track === 2),
      );
      expect(
        edited.timeline.clips
          .filter((c) => [1, 3].includes(c.track))
          .map((c) => [c.track, c.start, c.duration]),
      ).toEqual([
        [1, 0, 10],
        [1, 10, 10],
        [1, 20, 10],
        [3, 0, 10],
        [3, 10, 10],
        [3, 20, 10],
      ]);
      expect(
        edited.timeline.clips.find((c) => c.id === "b-roll-sound"),
      ).toMatchObject({ track: 3, link: "b-roll" });
      expect(await read()).toEqual(edited);
      await stepMcp(client, id);
      expect(await fixture.files()).toEqual(before);
    } finally {
      await client.close();
      server.stop(true);
      await fixture.close();
    }
  },
);

test("MCP reports clips left whole by auto-select razor and refuses an explicit razor", async () => {
  const fixture = await timelineFixture();
  const handler = createMcpHttpHandler({
    fetch: (url, init) => fixture.app.request(url, init),
  });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  const client = new Client({ name: "partial-auto-select", version: "1.0.0" });
  const result = z.object({
    structuredContent: z.object({ result: TimelineViewSchema }),
  });
  const title = `<div id="lower" class="clip" data-label="Lower third" data-start="0" data-duration="10" data-track-index="1">Lower third</div>`;
  const html = `<main data-composition-id="main" data-duration="10" data-fps="30"><video id="shot" src="shot.mp4" muted data-start="2" data-duration="2" data-track-index="0"></video>${title}<script>gsap.to("#lower", {opacity:1});</script></main>`;
  const index = join(fixture.project.path, "index.html");
  try {
    await writeFile(index, html);
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${server.port}/mcp`),
      ),
    );
    const read = async () =>
      result.parse(
        await client.callTool({
          name: "timeline_read",
          arguments: { projectId: fixture.project.id },
        }),
      ).structuredContent.result;
    for (const command of [{ type: "split", at: 90 }]) {
      const before = await read();
      const edited = result.parse(
        await client.callTool({
          name: "timeline_edit",
          arguments: {
            fullTimeline: true,
            projectId: fixture.project.id,
            expectedRevision: before.revision,
            commands: [command],
          },
        }),
      ).structuredContent.result;
      expect(edited.skippedClips).toEqual([
        {
          clipId: "lower",
          label: "Lower third",
          reason:
            "Lower third can't be split. A script on this page uses code Cutroom can't follow, such as a loop or a function.",
        },
      ]);
      expect(edited.timeline).not.toEqual(before.timeline);
      expect(edited.timeline.clips.find((clip) => clip.id === "lower")).toEqual(
        before.timeline.clips.find((clip) => clip.id === "lower"),
      );
      expect(await readFile(index, "utf8")).toContain(title);
      await stepMcp(client, fixture.project.id);
      expect((await read()).timeline).toEqual(before.timeline);
      expect(await readFile(index, "utf8")).toBe(html);
    }
    const before = await read();
    const refused = await client.callTool({
      name: "timeline_edit",
      arguments: {
        fullTimeline: true,
        projectId: fixture.project.id,
        expectedRevision: before.revision,
        commands: [{ type: "split", clipIds: ["lower"], at: 90 }],
      },
    });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain(
      "A script on this page uses code Cutroom can't follow, such as a loop or a function.",
    );
    expect((await read()).timeline).toEqual(before.timeline);
  } finally {
    await client.close();
    server.stop(true);
    await fixture.close();
  }
});

test("an insert whose file is not in the project changes nothing and names what is missing", async () => {
  const fixture = await timelineFixture();
  const { project } = fixture;
  const api = `/projects/${project.id}`;
  try {
    await writeFile(join(project.path, "still.png"), "still");
    const before = TimelineViewSchema.parse(
      await (await fixture.request(`${api}/timeline`)).json(),
    );
    const files = await fixture.files();
    const place = (...sources: string[]) =>
      fixture.request(`${api}/commands`, "POST", {
        expectedRevision: before.revision,
        commands: sources.map((src, index) => ({
          type: "insert",
          track: 5,
          at: index * 30,
          clip: { kind: "image", src, duration: 30 },
        })),
      });
    const refused = await place("still.png", "typo.png", "assets/gone.png");
    expect(refused.status).toBe(422);
    expect(await refused.json()).toEqual({
      code: "not_found",
      error:
        "Not in this project: assets/gone.png, typo.png. Add the files to Media, or correct the path.",
    });
    expect(await fixture.files()).toEqual(files);
    const placed = await place("still.png", "https://example.com/web.png");
    expect(placed.status, await placed.text()).toBe(200);
  } finally {
    await fixture.close();
  }
});

for (const [name, command, expectedPicture] of [
  [
    "Q",
    { type: "trim", clipId: "shot", edge: "start", to: 90, ripple: true },
    [
      ["shot", 60, 30],
      ["later", 90, 360],
    ],
  ],
  [
    "W",
    { type: "trim", clipId: "shot", edge: "end", to: 90, ripple: true },
    [
      ["shot", 60, 30],
      ["later", 90, 360],
    ],
  ],
  [
    "Shift+X",
    { type: "remove", clipIds: ["shot"], ripple: true },
    [["later", 60, 360]],
  ],
  [
    "insert ripple",
    {
      type: "insert",
      track: 0,
      at: 120,
      mode: "insert",
      clip: { id: "inserted", kind: "image", src: "still.png", duration: 30 },
    },
    [
      ["shot", 60, 60],
      ["inserted", 120, 30],
      ["later", 150, 360],
    ],
  ],
] satisfies [string, CommandInput, (string | number)[][]][]) {
  test(`${name} uses the same sync lock rule in the editor and MCP`, async () => {
    const fixture = await timelineFixture();
    const { project } = fixture;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: createMcpHttpHandler({
        fetch: (url, init) => fixture.app.request(url, init),
      }),
    });
    const client = new Client({ name: "ripple-sync", version: "1" });
    const api = `/projects/${project.id}`;
    const index = join(project.path, "index.html");
    const html = `<main data-composition-id="main" data-duration="16" data-fps="30"><video id="shot" src="shot.mp4" muted data-start="2" data-duration="2" data-media-start="2" data-track-index="0"></video><video id="later" src="shot.mp4" muted data-start="4" data-duration="12" data-track-index="0"></video><div id="lower" class="clip" data-label="Lower third" data-start="0" data-duration="10" data-track-index="1"><video src="shot.mp4" muted></video></div><div id="later-title" class="clip" data-start="14" data-duration="2" data-track-index="1">Later cue</div><script>gsap.to("#lower", {opacity:1});</script></main>`;
    const read = async () =>
      TimelineViewSchema.parse(
        await (await fixture.request(`${api}/timeline`)).json(),
      );
    const result = z.object({
      structuredContent: z.object({ result: TimelineViewSchema }),
    });
    try {
      await writeFile(join(project.path, "still.png"), "still");
      await writeFile(index, html);
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${server.port}/mcp`),
        ),
      );
      const before = await read();
      const files = await fixture.files();
      const reason = `Command 1 (${command.type}): Lower third on V2 can't be cut here. A script on this page uses code Cutroom can't follow, such as a loop or a function. Turn off sync lock on V2 to ripple without it.`;
      const response = await fixture.request(`${api}/commands`, "POST", {
        expectedRevision: before.revision,
        commands: [command],
      });
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({
        error: reason,
        code: "unsupported",
        command: 0,
      });
      const mcpEdit = (expectedRevision: string) =>
        client.callTool({
          name: "timeline_edit",
          arguments: {
            fullTimeline: true,
            projectId: project.id,
            expectedRevision,
            commands: [command],
          },
        });
      const refused = await mcpEdit(before.revision);
      expect(refused.isError).toBe(true);
      expect(refused.content).toEqual([
        { type: "text", text: expect.stringContaining(reason) },
      ]);
      expect(await read()).toEqual(before);
      expect(await fixture.files()).toEqual(files);
      const optOut = await fixture.request(`${api}/commands`, "POST", {
        expectedRevision: before.revision,
        commands: [{ type: "setTrack", index: 1, syncLock: false }],
      });
      expect(optOut.status).toBe(200);
      const optedOut = await read();
      const ownerCommand =
        command.type === "insert"
          ? { ...command, clip: { ...command.clip, id: "owner-inserted" } }
          : command;
      const owner = await fixture.request(`${api}/commands`, "POST", {
        expectedRevision: optedOut.revision,
        commands: [ownerCommand],
      });
      expect(owner.status).toBe(200);
      const ownerEdit = TimelineViewSchema.parse(await owner.json());
      expect(
        ownerEdit.timeline.tracks.find(({ index }) => index === 1),
      ).toMatchObject({ autoSelect: true, syncLock: false });
      expect(
        ownerEdit.timeline.clips.filter(({ track }) => track === 1),
      ).toEqual(before.timeline.clips.filter(({ track }) => track === 1));
      await fixture.request(`${api}/history/undo`, "POST", {});
      expect((await read()).timeline).toEqual(optedOut.timeline);

      const edited = result.parse(await mcpEdit(optedOut.revision))
        .structuredContent.result;
      expect(edited.skippedClips ?? []).toEqual([]);
      expect(
        edited.timeline.clips
          .filter((clip) => clip.track === 0)
          .map((clip) => [clip.id, clip.start, clip.duration]),
      ).toEqual(expectedPicture);
      expect(edited.timeline.clips.filter((clip) => clip.track === 1)).toEqual(
        before.timeline.clips.filter((clip) => clip.track === 1),
      );
      expect((await read()).timeline).toEqual(edited.timeline);
      await stepMcp(client, project.id);
      expect((await read()).timeline).toEqual(optedOut.timeline);
      await fixture.request(`${api}/history/undo`, "POST", {});
      expect((await read()).timeline).toEqual(before.timeline);
      expect(await readFile(index, "utf8")).toBe(html);
    } finally {
      await client.close();
      await server.stop(true);
      await fixture.close();
    }
  });
}

for (const destination of ["new", "free", "partner"] as const) {
  test(`HTTP and MCP paste route linked sound to a ${destination} track and preserve another pair`, async () => {
    const fixture = await timelineFixture();
    const { project } = fixture;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: createMcpHttpHandler({
        fetch: (url, init) => fixture.app.request(url, init),
      }),
    });
    const client = new Client({ name: "paste-sound-routing", version: "1" });
    const result = z.object({
      structuredContent: z.object({ result: TimelineViewSchema }),
    });
    const copied = z.object({
      structuredContent: z.object({ result: ClipboardSchema }),
    });
    try {
      const media = Bun.spawnSync(
        [
          "ffmpeg",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "color=c=blue:s=64x36:r=30:d=6",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:duration=6",
          "-shortest",
          join(project.path, "source.mp4"),
        ],
        { stderr: "pipe" },
      );
      expect(media.exitCode, media.stderr.toString()).toBe(0);
      await writeFile(
        join(project.path, "index.html"),
        `<!doctype html><html><body><main data-composition-id="main" data-fps="30" data-duration="8">
        <video id="picture" src="source.mp4" muted data-start="0" data-duration="1" data-track-index="1" data-link="source"></video>
        <audio id="sound" src="source.mp4" data-start="0" data-duration="1" data-track-index="2" data-link="source"></audio>
        <video id="other-picture" src="source.mp4" muted data-start="4" data-duration="2" data-track-index="0" data-link="other"></video>
        <audio id="other-sound" src="source.mp4" data-start="4" data-duration="2" data-track-index="2" data-link="other"></audio>
        ${
          destination === "partner"
            ? `
          <video id="destination" src="source.mp4" muted data-start="4" data-duration="2" data-track-index="1" data-link="destination"></video>
          <audio id="destination-sound" src="source.mp4" data-start="4" data-duration="2" data-track-index="4" data-link="destination"></audio>`
            : ""
        }
        </main></body></html>`,
      );
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${server.port}/mcp`),
        ),
      );
      const read = async () =>
        result.parse(
          await client.callTool({
            name: "timeline_read",
            arguments: { projectId: project.id },
          }),
        ).structuredContent.result;
      const api = `/projects/${project.id}`;
      if (destination !== "new") {
        const response = await fixture.request(`${api}/commands`, "POST", {
          expectedRevision: (await read()).revision,
          commands: [{ type: "setTrack", index: 3, kind: "audio" }],
        });
        expect(response.status).toBe(200);
      }
      const before = await read();
      const copy = copied.parse(
        await client.callTool({
          name: "timeline_copy",
          arguments: {
            projectId: project.id,
            expectedRevision: before.revision,
            clipIds: ["picture"],
          },
        }),
      ).structuredContent.result;
      const commands = [{ type: "paste", clipboardId: copy.id, at: 135 }];
      for (const route of ["http", "mcp"]) {
        const edited =
          route === "http"
            ? TimelineViewSchema.parse(
                await (
                  await fixture.request(`${api}/commands`, "POST", {
                    expectedRevision: (await read()).revision,
                    commands,
                  })
                ).json(),
              )
            : result.parse(
                await client.callTool({
                  name: "timeline_edit",
                  arguments: {
                    fullTimeline: true,
                    projectId: project.id,
                    expectedRevision: (await read()).revision,
                    commands,
                  },
                }),
              ).structuredContent.result;
        expect(
          edited.timeline.clips.filter((clip) => clip.link === "other"),
        ).toEqual(
          before.timeline.clips.filter((clip) => clip.link === "other"),
        );
        const picture = edited.timeline.clips.find(
          (clip) => clip.kind === "video" && clip.start === 135,
        )!;
        expect(picture).toMatchObject({ track: 1, duration: 30 });
        const sound = edited.timeline.clips.find(
          (clip) => clip.kind === "audio" && clip.link === picture.link,
        )!;
        expect(sound).toMatchObject({
          track: destination === "partner" ? 4 : 3,
          start: 135,
          duration: 30,
        });
        if (destination === "partner")
          expect(
            edited.timeline.clips
              .filter((clip) => clip.id.startsWith("destination"))
              .map((clip) => [clip.track, clip.start, clip.duration]),
          ).toEqual([
            [1, 120, 15],
            [1, 165, 15],
            [4, 120, 15],
            [4, 165, 15],
          ]);
        expect((await read()).timeline).toEqual(edited.timeline);
        if (route === "http")
          await fixture.request(`${api}/history/undo`, "POST");
        else await stepMcp(client, project.id);
        expect((await read()).timeline).toEqual(before.timeline);
      }
    } finally {
      await client.close();
      await server.stop(true);
      await fixture.close();
    }
  });
}

test("a cut survives a flurry of copies in another project and only pastes in its own timelines", async () => {
  const fixture = await timelineFixture();
  const { project } = fixture;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: createMcpHttpHandler({
      fetch: (url, init) => fixture.app.request(url, init),
    }),
  });
  const client = new Client({ name: "clipboard-test", version: "1" });
  const viewResult = z.object({
    structuredContent: z.object({ result: TimelineViewSchema }),
  });
  const copyResult = z.object({
    structuredContent: z.object({ result: ClipboardSchema }),
  });
  try {
    await mkdir(join(project.path, "scenes"));
    const tone = Bun.spawnSync(
      [
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=6",
        join(project.path, "tone.wav"),
      ],
      { stderr: "pipe" },
    );
    expect(tone.exitCode, tone.stderr.toString()).toBe(0);
    await writeFile(
      join(project.path, "index.html"),
      `<!doctype html><html><body><main data-composition-id="main" data-duration="12" data-fps="30">
      <div id="picture" data-start="1" data-duration="2" data-track-index="0" data-link="pair" data-label="Picture"><span>Copied content</span></div>
      <audio src="tone.wav" id="sound" data-start="0.5" data-duration="3" data-track-index="1" data-link="pair"></audio>
    </main></body></html>`,
    );
    await writeFile(
      join(project.path, "scenes/other.html"),
      `<template><main data-composition-id="other" data-duration="12" data-fps="30"></main></template>`,
    );
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${server.port}/mcp`),
      ),
    );
    const read = async (composition = "index.html") =>
      viewResult.parse(
        await client.callTool({
          name: "timeline_read",
          arguments: { projectId: project.id, composition },
        }),
      ).structuredContent.result;
    const before = await read();
    const api = `/projects/${project.id}`;
    const historyBefore = await (
      await fixture.request(`${api}/history`)
    ).json();
    const copy = copyResult.parse(
      await client.callTool({
        name: "timeline_copy",
        arguments: {
          projectId: project.id,
          expectedRevision: before.revision,
          clipIds: ["picture"],
        },
      }),
    ).structuredContent.result;
    expect(copy.clips.map((clip) => clip.id)).toEqual(["picture", "sound"]);
    expect(await (await fixture.request(`${api}/history`)).json()).toEqual(
      historyBefore,
    );
    const edit = async (composition: string, commands: CommandInput[]) =>
      viewResult.parse(
        await client.callTool({
          name: "timeline_edit",
          arguments: {
            fullTimeline: true,
            projectId: project.id,
            composition,
            expectedRevision: (await read(composition)).revision,
            commands,
          },
        }),
      ).structuredContent.result;
    await edit("index.html", [{ type: "remove", clipIds: ["picture"] }]);
    expect((await read()).timeline.clips).toHaveLength(0);
    const paste: CommandInput = {
      type: "paste",
      clipboardId: copy.id,
      at: 120,
    };
    const another = await fixture.store.create({ name: "Other project" });
    await addStarterClips(another);
    const anotherView = TimelineViewSchema.parse(
      await (await fixture.request(`/projects/${another.id}/timeline`)).json(),
    );
    const ids = [];
    for (let i = 0; i <= CLIPBOARD_HISTORY; i++) {
      const response = await fixture.request(
        `/projects/${another.id}/timeline/copy`,
        "POST",
        { expectedRevision: anotherView.revision, clipIds: ["headline"] },
      );
      ids.push(ClipboardSchema.parse(await response.json()).id);
    }
    const otherBefore = await read("scenes/other.html");
    const other = await edit("scenes/other.html", [paste]);
    expect(
      other.timeline.clips.map((clip) => [
        clip.track,
        clip.start,
        clip.duration,
      ]),
    ).toEqual([
      [0, 135, 60],
      [1, 120, 90],
    ]);
    expect(other.timeline.clips[1]).toMatchObject({
      src: "../tone.wav",
      sourceDuration: 6,
    });
    expect(other.timeline.clips[0]!.link).toBe(other.timeline.clips[1]!.link);
    expect(other.timeline.clips[0]!.link).not.toBe("pair");
    expect(
      await readFile(join(project.path, "scenes/other.html"), "utf8"),
    ).toContain("<span>Copied content</span>");
    await stepMcp(client, project.id);
    expect((await read("scenes/other.html")).timeline).toEqual(
      otherBefore.timeline,
    );
    await stepMcp(client, project.id, "redo");
    expect((await read("scenes/other.html")).timeline).toEqual(other.timeline);
    await stepMcp(client, project.id);
    const repasted = await edit("scenes/other.html", [paste]);
    expect(
      repasted.timeline.clips.every(
        (clip) => !other.timeline.clips.some((old) => old.id === clip.id),
      ),
    ).toBe(true);
    const restored = await edit("index.html", [paste]);
    expect(restored.timeline.clips).toHaveLength(2);
    const refused = await client.callTool({
      name: "timeline_edit",
      arguments: {
        fullTimeline: true,
        projectId: another.id,
        expectedRevision: anotherView.revision,
        commands: [paste],
      },
    });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused)).toContain(
      "clipboard is unavailable in this project",
    );
    const pasteThere = (clipboardId: string) =>
      fixture.request(`/projects/${another.id}/commands`, "POST", {
        expectedRevision: anotherView.revision,
        commands: [{ type: "paste", clipboardId, at: 360 }],
      });
    expect((await pasteThere(ids[0]!)).status).toBe(422);
    expect((await pasteThere(ids[1]!)).status).toBe(200);
  } finally {
    await client.close();
    await server.stop(true);
    await fixture.close();
  }
});

test("clipboard copy refuses clips a copy could not look like and stale revisions without changing files", async () => {
  const fixture = await timelineFixture();
  const { project } = fixture;
  try {
    await writeFile(
      join(project.path, "index.html"),
      `<!doctype html><html><head><style>#lower:last-child{color:white}</style></head><body><main data-composition-id="main" data-duration="12"><div id="lower" data-label="Lower third" data-start="0" data-duration="12"></div></main></body></html>`,
    );
    const api = `/projects/${project.id}`;
    const view = TimelineViewSchema.parse(
      await (await fixture.request(`${api}/timeline`)).json(),
    );
    const files = await fixture.files();
    const restricted = await fixture.request(`${api}/timeline/copy`, "POST", {
      expectedRevision: view.revision,
      clipIds: ["lower"],
    });
    expect(restricted.status).toBe(422);
    expect((await restricted.json()).error).toContain(
      "Lower third can't be copied",
    );
    const stale = await fixture.request(`${api}/timeline/copy`, "POST", {
      expectedRevision: "old",
      clipIds: ["lower"],
    });
    expect(stale.status).toBe(409);
    expect(await fixture.files()).toEqual(files);
  } finally {
    await fixture.close();
  }
});

test("track view settings stay outside history and survive real-edit undo and redo", async () => {
  const fixture = await timelineFixture();
  const { project, store } = fixture;
  const ledger = await store.history(project);
  const endpoint = `/projects/${project.id}`;
  const settings = {
    density: "compact",
    heights: { "0": 120 },
    destinations: {},
  };
  const save = (view: unknown, composition = "index.html") =>
    fixture.request(
      `${endpoint}/timeline-view?composition=${composition}`,
      "PUT",
      view,
    );
  const read = async () =>
    TimelineViewSchema.parse(
      await (await fixture.request(`${endpoint}/timeline`)).json(),
    );
  try {
    const original = await fixture.files();
    await ledger.checkpoint();
    const initial = ledger.list().length;
    expect((await save(settings)).status).toBe(200);
    await ledger.checkpoint();
    expect(ledger.list()).toHaveLength(initial);
    expect(await fixture.files()).toEqual(original);
    const before = await read();
    expect(
      (
        await fixture.request(`${endpoint}/commands`, "POST", {
          expectedRevision: before.revision,
          commands: [{ type: "setTrack", index: 0, name: "Picture" }],
        })
      ).status,
    ).toBe(200);
    expect(ledger.list()).toHaveLength(initial + 1);
    const tall = { density: "tall", heights: {}, destinations: {} };
    expect((await save(tall)).status).toBe(200);
    await ledger.checkpoint();
    expect(ledger.list()).toHaveLength(initial + 1);
    expect(
      (await fixture.request(`${endpoint}/history/undo`, "POST", {})).status,
    ).toBe(200);
    expect((await read()).timeline.tracks[0]?.name).not.toBe("Picture");
    expect(
      await (await fixture.request(`${endpoint}/timeline-view`)).json(),
    ).toEqual(tall);
    expect(
      (await fixture.request(`${endpoint}/history/redo`, "POST", {})).status,
    ).toBe(200);
    expect((await read()).timeline.tracks[0]?.name).toBe("Picture");
    expect(
      await (await fixture.request(`${endpoint}/timeline-view`)).json(),
    ).toEqual(tall);
    // A second composition has its own preferences; concurrent saves retain both entries.
    await writeFile(join(project.path, "second.html"), original[0]!);
    const responses = await Promise.all([
      save(settings, "./index.html"),
      save({ density: "normal", heights: { "1": 80 } }, "second.html"),
    ]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(
      JSON.parse(
        await readFile(join(project.path, ".cutroom/view.json"), "utf8"),
      ),
    ).toEqual({
      sources: {},
      places: {},
      timelines: {
        "index.html": settings,
        "second.html": {
          density: "normal",
          heights: { "1": 80 },
          destinations: {},
        },
      },
    });
  } finally {
    await fixture.close();
  }
});

test("destination tracks are read and set by themselves, outside history and other view preferences", async () => {
  const fixture = await timelineFixture();
  const { project, store } = fixture;
  const ledger = await store.history(project);
  const endpoint = `/projects/${project.id}`;
  const destinations = async (method = "GET", body?: unknown) => {
    const response = await fixture.request(
      `${endpoint}/timeline-destinations`,
      method,
      body,
    );
    return { status: response.status, body: await response.json() };
  };
  try {
    const { timeline, revision } = TimelineViewSchema.parse(
      await (await fixture.request(`${endpoint}/timeline`)).json(),
    );
    // Nothing chosen: the first video track, and the empty audio row the headers show as A1.
    expect(timeline.tracks.map(({ index, kind }) => [index, kind])).toEqual([
      [0, "video"],
      [1, "video"],
      [2, "video"],
    ]);
    const initial = {
      video: 0,
      audio: 3,
      videoEnabled: true,
      audioEnabled: true,
    };
    expect((await destinations()).body).toEqual(initial);
    const spare = 4;
    expect(
      (
        await fixture.request(`${endpoint}/commands`, "POST", {
          expectedRevision: revision,
          commands: [{ type: "setTrack", index: spare, kind: "video" }],
        })
      ).status,
    ).toBe(200);
    await fixture.request(`${endpoint}/timeline-view`, "PUT", {
      density: "compact",
      heights: { "0": 120 },
    });
    await ledger.checkpoint();
    const entries = ledger.list().length;
    const files = await fixture.files();
    expect(await destinations("PUT", { video: spare })).toEqual({
      status: 200,
      body: { ...initial, video: spare },
    });
    expect(
      (await destinations("PUT", { audioEnabled: false })).body,
    ).toMatchObject({
      video: spare,
      audio: initial.audio,
      videoEnabled: true,
      audioEnabled: false,
    });
    await ledger.checkpoint();
    expect(ledger.list()).toHaveLength(entries);
    expect(await fixture.files()).toEqual(files);
    expect(
      await (await fixture.request(`${endpoint}/timeline-view`)).json(),
    ).toEqual({
      density: "compact",
      heights: { "0": 120 },
      destinations: { video: spare, audioEnabled: false },
    });
    // A track of the other kind, or one the timeline lacks, is refused and nothing changes.
    for (const wrong of [{ audio: spare }, { video: spare + 5 }])
      expect((await destinations("PUT", wrong)).status).toBe(422);
    expect((await destinations()).body.video).toBe(spare);
    // Undo removes the chosen track, so placement falls back to the first one.
    expect(
      (await fixture.request(`${endpoint}/history/undo`, "POST", {})).status,
    ).toBe(200);
    expect((await destinations()).body).toMatchObject({
      ...initial,
      audioEnabled: false,
    });
    // Choices sent at the same moment are both kept.
    await Promise.all([
      destinations("PUT", { videoEnabled: false }),
      destinations("PUT", { audioEnabled: true }),
    ]);
    expect((await destinations()).body).toMatchObject({
      videoEnabled: false,
      audioEnabled: true,
    });
  } finally {
    await fixture.close();
  }
});

test("missing or malformed view preferences use defaults and do not block timeline edits", async () => {
  const fixture = await timelineFixture();
  const { project } = fixture;
  const endpoint = `/projects/${project.id}`;
  const defaults = { density: "normal", heights: {}, destinations: {} };
  try {
    expect(
      await (await fixture.request(`${endpoint}/timeline-view`)).json(),
    ).toEqual(defaults);
    await mkdir(join(project.path, ".cutroom"), { recursive: true });
    for (const corrupt of [
      "{broken",
      JSON.stringify({
        timelines: {
          "index.html": { density: "giant", heights: { "0": 500 } },
        },
      }),
    ]) {
      await writeFile(join(project.path, ".cutroom/view.json"), corrupt);
      expect(
        await (await fixture.request(`${endpoint}/timeline-view`)).json(),
      ).toEqual(defaults);
      const view = TimelineViewSchema.parse(
        await (await fixture.request(`${endpoint}/timeline`)).json(),
      );
      expect(
        (
          await fixture.request(`${endpoint}/commands`, "POST", {
            expectedRevision: view.revision,
            commands: [{ type: "setTrack", index: 0, name: corrupt }],
          })
        ).status,
      ).toBe(200);
    }
    expect(
      (
        await fixture.request(`${endpoint}/timeline-view`, "PUT", {
          density: "compact",
          heights: {},
        })
      ).status,
    ).toBe(200);
    expect(
      await (await fixture.request(`${endpoint}/timeline-view`)).json(),
    ).toEqual({ density: "compact", heights: {}, destinations: {} });
  } finally {
    await fixture.close();
  }
});

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "agents duck a bed under a voice and normalize a clip's loudness with the server's measurements, each in one undo step",
  async () => {
    const fixture = await timelineFixture();
    const { project } = fixture;
    // Speech 1-2 s and 5-6 s over a 7 s bed; the voice alone measures well under -16 LUFS.
    for (const [name, expression] of [
      ["voice.wav", "0.1*sin(2*PI*440*t)*(between(t,1,2)+between(t,5,6))"],
      ["music.wav", "0.3*sin(2*PI*110*t)"],
    ])
      expect(
        Bun.spawnSync([
          "ffmpeg",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          `aevalsrc='${expression}':d=7:s=48000`,
          join(project.path, name!),
        ]).exitCode,
      ).toBe(0);
    await writeFile(
      join(project.path, "index.html"),
      `<main data-composition-id="main" data-duration="7" data-fps="30"><audio id="voice" src="voice.wav" data-start="0" data-duration="7" data-track-index="0"></audio><audio id="music" src="music.wav" data-start="0" data-duration="7" data-track-index="1"></audio></main>`,
    );
    let moveDuringMeasurement = true;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: createMcpHttpHandler({
        fetch: async (url, init) => {
          if (!moveDuringMeasurement || !url.includes("/audio/duck"))
            return fixture.app.request(url, init);
          moveDuringMeasurement = false;
          // The editor tries a later start while the agent measures, then reverts it.
          const path = `/projects/${project.id}`;
          const before = TimelineViewSchema.parse(
            await (await fixture.request(`${path}/timeline`)).json(),
          );
          const moved = await fixture.request(`${path}/commands`, "POST", {
            expectedRevision: before.revision,
            commands: [{ type: "move", clipIds: ["voice"], by: 30 }],
          });
          expect(moved.status).toBe(200);
          const plan = await fixture.app.request(url, init);
          expect(
            (await fixture.request(`${path}/history/undo`, "POST")).status,
          ).toBe(200);
          return plan;
        },
      }),
    });
    const client = new Client({ name: "audio-test", version: "1" });
    const reply = z.object({
      structuredContent: z.object({
        result: z.looseObject({
          measured: z.looseObject({}),
          changes: z.looseObject({}),
        }),
      }),
    });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${server.port}/mcp`),
        ),
      );
      const timeline = async () =>
        TimelineViewSchema.parse(
          await (
            await fixture.request(`/projects/${project.id}/timeline`)
          ).json(),
        ).timeline;
      const initial = await timeline();
      const duck = () =>
        client.callTool({
          name: "audio_duck",
          arguments: { projectId: project.id, bed: "music" },
        });
      const stale = await duck();
      expect(stale.isError).toBe(true);
      expect(JSON.stringify(stale.content)).toContain("409");
      expect(await timeline()).toEqual(initial);
      const ducked = reply.parse(await duck()).structuredContent.result;
      expect(ducked.measured).toMatchObject({ voices: ["voice"], speech: 2 });
      const music = (await timeline()).clips.find(({ id }) => id === "music")!;
      const points = volumePoints(music.automation, initial.fps)!;
      const level = (frame: number) =>
        points.find((point) => point.frame >= frame)!.gain;
      // Down 12 dB through each phrase, back at full level between them.
      expect(level(45)).toBeCloseTo(10 ** (-12 / 20), 3);
      expect(level(105)).toBe(1);
      expect(level(165)).toBeCloseTo(10 ** (-12 / 20), 3);
      const normalized = reply.parse(
        await client.callTool({
          name: "audio_loudness",
          arguments: { projectId: project.id, clipIds: ["voice"] },
        }),
      ).structuredContent.result;
      const [measured] = z
        .object({
          clips: z.array(
            z.object({
              measured: z.number(),
              volume: z.number(),
              reaches: z.number(),
            }),
          ),
        })
        .parse(normalized.measured).clips;
      expect(measured!.reaches).toBe(-16);
      expect(
        (await timeline()).clips.find(({ id }) => id === "voice")!.volume,
      ).toBeCloseTo(10 ** ((-16 - measured!.measured) / 20), 4);
      await stepMcp(client, project.id);
      await stepMcp(client, project.id);
      expect(await timeline()).toEqual(initial);
    } finally {
      await client.close();
      server.stop(true);
      await fixture.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "normalizing a batch with a line too quiet for +12 dB holds that clip at the limit and levels the rest, in one undo step",
  async () => {
    const fixture = await timelineFixture();
    const { project } = fixture;
    // Three 2 s lines of one voice: one far too quiet for +12 dB to reach -16 LUFS, two within it.
    expect(
      Bun.spawnSync([
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "aevalsrc='(0.004*between(t,0,2)+0.1*between(t,2,4)+0.06*between(t,4,6))*sin(2*PI*440*t)':d=6:s=48000",
        join(project.path, "voice.wav"),
      ]).exitCode,
    ).toBe(0);
    const ids = ["quiet", "loud", "middle"];
    await writeFile(
      join(project.path, "index.html"),
      `<main data-composition-id="main" data-duration="6" data-fps="30">${ids
        .map(
          (id, index) =>
            `<audio id="${id}" src="voice.wav" data-start="${index * 2}" data-duration="2" data-media-start="${index * 2}" data-track-index="0"></audio>`,
        )
        .join("")}</main>`,
    );
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: createMcpHttpHandler({
        fetch: (url, init) => fixture.app.request(url, init),
      }),
    });
    const client = new Client({ name: "audio-test", version: "1" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${server.port}/mcp`),
        ),
      );
      const volumes = async () =>
        TimelineViewSchema.parse(
          await (
            await fixture.request(`/projects/${project.id}/timeline`)
          ).json(),
        ).timeline.clips.map(({ volume }) => volume);
      const reply = await client.callTool({
        name: "audio_loudness",
        arguments: { projectId: project.id, clipIds: ids },
      });
      expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
      const { clips } = z
        .object({
          structuredContent: z.object({
            result: z.object({
              measured: z.object({
                clips: z.array(
                  z.object({
                    measured: z.number(),
                    volume: z.number(),
                    reaches: z.number(),
                  }),
                ),
              }),
            }),
          }),
        })
        .parse(reply).structuredContent.result.measured;
      const [quiet, loud, middle] = clips;
      expect(quiet!.volume).toBe(MAX_AUDIO_GAIN);
      expect(quiet!.reaches).toBe(
        Math.round((quiet!.measured + MAX_AUDIO_GAIN_DB) * 10) / 10,
      );
      expect(quiet!.reaches).toBeLessThan(-17);
      expect([loud!.reaches, middle!.reaches]).toEqual([-16, -16]);
      const applied = await volumes();
      expect(applied[0]).toBe(MAX_AUDIO_GAIN);
      expect(applied[1]).toBeCloseTo(10 ** ((-16 - loud!.measured) / 20), 4);
      expect(applied[2]).toBeCloseTo(10 ** ((-16 - middle!.measured) / 20), 4);
      await stepMcp(client, project.id);
      expect(await volumes()).toEqual([null, null, null]);
      await stepMcp(client, project.id, "redo");
      expect(await volumes()).toEqual(applied);
    } finally {
      await client.close();
      server.stop(true);
      await fixture.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "agents duck a bed whose points reach +12 dB, keeping those points and reading back points they can write, in one undo step",
  async () => {
    const fixture = await timelineFixture();
    const { project } = fixture;
    // Speech 1-2 s and 5-6 s over a 7 s bed that rises from half level to +12 dB at 3.5 s.
    for (const [name, expression] of [
      ["voice.wav", "0.1*sin(2*PI*440*t)*(between(t,1,2)+between(t,5,6))"],
      ["music.wav", "0.3*sin(2*PI*110*t)"],
    ])
      expect(
        Bun.spawnSync([
          "ffmpeg",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          `aevalsrc='${expression}':d=7:s=48000`,
          join(project.path, name!),
        ]).exitCode,
      ).toBe(0);
    const automation = JSON.stringify({
      version: 1,
      lanes: [
        {
          target: "volume",
          points: [
            { t: 0, v: 0.5 },
            { t: 3.5, v: MAX_AUDIO_GAIN },
            { t: 7, v: MAX_AUDIO_GAIN },
          ],
        },
      ],
    }).replaceAll('"', "&quot;");
    await writeFile(
      join(project.path, "index.html"),
      `<main data-composition-id="main" data-duration="7" data-fps="30"><audio id="voice" src="voice.wav" data-start="0" data-duration="7" data-track-index="0"></audio><audio id="music" src="music.wav" data-start="0" data-duration="7" data-track-index="1" data-automation="${automation}"></audio></main>`,
    );
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: createMcpHttpHandler({
        fetch: (url, init) => fixture.app.request(url, init),
      }),
    });
    const client = new Client({ name: "audio-test", version: "1" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${server.port}/mcp`),
        ),
      );
      const view = async () =>
        TimelineViewSchema.parse(
          await (
            await fixture.request(`/projects/${project.id}/timeline`)
          ).json(),
        );
      const initial = await view();
      const read = z
        .object({
          structuredContent: z.object({
            result: z.object({
              timeline: z.object({
                clips: z.array(
                  z.looseObject({
                    id: z.string(),
                    automation: z
                      .object({ volume: z.array(z.looseObject({})) })
                      .nullable(),
                  }),
                ),
              }),
            }),
          }),
        })
        .parse(
          await client.callTool({
            name: "timeline_read",
            arguments: { projectId: project.id },
          }),
        );
      const written = await client.callTool({
        name: "timeline_edit",
        arguments: {
          projectId: project.id,
          expectedRevision: initial.revision,
          commands: [
            {
              type: "setClip",
              clipId: "music",
              automation: {
                volume: read.structuredContent.result.timeline.clips.find(
                  ({ id }) => id === "music",
                )!.automation!.volume,
              },
            },
          ],
        },
      });
      expect(written.isError, JSON.stringify(written.content)).not.toBe(true);
      const ducked = await client.callTool({
        name: "audio_duck",
        arguments: { projectId: project.id, bed: "music" },
      });
      expect(ducked.isError, JSON.stringify(ducked.content)).not.toBe(true);
      const after = await view();
      const points = volumePoints(
        after.timeline.clips.find(({ id }) => id === "music")!.automation,
        after.timeline.fps,
      )!;
      expect(
        points.every(({ gain }) => gain <= MAX_AUDIO_GAIN),
        JSON.stringify(points),
      ).toBe(true);
      // Between the phrases the bed keeps its +12 dB point; under the second it comes down 12 dB.
      expect(points.find(({ frame }) => frame === 105)!.gain).toBe(
        MAX_AUDIO_GAIN,
      );
      expect(points.find(({ frame }) => frame >= 165)!.gain).toBeCloseTo(
        MAX_AUDIO_GAIN * 10 ** (-12 / 20),
        5,
      );
      await stepMcp(client, project.id);
      expect((await view()).timeline).toEqual(initial.timeline);
      await stepMcp(client, project.id, "redo");
      expect((await view()).timeline).toEqual(after.timeline);
    } finally {
      await client.close();
      server.stop(true);
      await fixture.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "agents carve a bed under a voice in the bands it speaks in, replacing a carve HyperFrames Studio wrote, in one undo step",
  async () => {
    const fixture = await timelineFixture();
    const { project } = fixture;
    // A voice loudest around 2.5 kHz, speaking 1-2 s and 5-6 s over a 7 s bed.
    for (const [name, expression] of [
      [
        "voice.wav",
        "(0.2*sin(2*PI*2500*t)+0.02*sin(2*PI*200*t))*(between(t,1,2)+between(t,5,6))",
      ],
      ["music.wav", "0.3*sin(2*PI*110*t)"],
    ])
      expect(
        Bun.spawnSync([
          "ffmpeg",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          `aevalsrc='${expression}':d=7:s=48000`,
          join(project.path, name!),
        ]).exitCode,
      ).toBe(0);
    // Studio's carve from before its one-knob settings: one voice and a 6 dB depth.
    const studioChain = {
      version: 1,
      nodes: [
        { type: "compressor", id: "n1" },
        {
          type: "peaking",
          id: "n2",
          fromCarve: true,
          params: { frequency: 400, gain: -6, q: 1.4 },
        },
        {
          type: "peaking",
          id: "n3",
          fromCarve: true,
          params: { frequency: 630, gain: -3, q: 1.4 },
        },
        { type: "gain", id: "n4", params: { gain: -3 } },
      ],
    };
    await writeFile(
      join(project.path, "index.html"),
      `<main data-composition-id="main" data-duration="7" data-fps="30"><audio id="voice" src="voice.wav" data-start="0" data-duration="7" data-track-index="0"></audio><audio id="music" src="music.wav" data-start="0" data-duration="7" data-track-index="1" data-fx-chain='${JSON.stringify(studioChain)}' data-fx-carve='{"source":"voice","maxCutDb":6}'></audio></main>`,
    );
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: createMcpHttpHandler({
        fetch: (url, init) => fixture.app.request(url, init),
      }),
    });
    const client = new Client({ name: "audio-test", version: "1" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${server.port}/mcp`),
        ),
      );
      const music = async () =>
        TimelineViewSchema.parse(
          await (
            await fixture.request(`/projects/${project.id}/timeline`)
          ).json(),
        ).timeline.clips.find(({ id }) => id === "music")!;
      const before = await music();
      expect(before.carve).toEqual({
        enabled: true,
        sources: ["voice"],
        strength: 0.25,
      });
      expect(before.fx.map((node) => node.carve ?? false)).toEqual([
        false,
        true,
        true,
        false,
      ]);
      const carved = z
        .object({
          structuredContent: z.object({
            result: z.looseObject({
              measured: z.object({
                voices: z.array(z.string()),
                bands: z.array(
                  z.object({
                    freq: z.number(),
                    gainDb: z.number(),
                    q: z.number(),
                  }),
                ),
              }),
            }),
          }),
        })
        .parse(
          await client.callTool({
            name: "audio_carve",
            arguments: { projectId: project.id, bed: "music", strength: 0.5 },
          }),
        ).structuredContent.result.measured;
      expect(carved.voices).toEqual(["voice"]);
      const deepest = carved.bands.toSorted((a, b) => a.gainDb - b.gainDb)[0]!;
      expect(deepest.freq).toBe(2500);
      const after = await music();
      expect(after.carve).toEqual({
        enabled: true,
        sources: ["voice"],
        strength: 0.5,
      });
      // The new cuts take the old ones' place; the hand-made effects around them stay.
      expect(
        after.fx.map(({ id, type, carve }) => [type, carve ?? false]),
      ).toEqual([
        ["compressor", false],
        ...carved.bands.map(() => ["peaking", true]),
        ["gain", false],
      ]);
      expect(
        after.fx
          .filter((node) => node.carve)
          .map(({ params }) => [params.frequency, params.gain, params.q]),
      ).toEqual(carved.bands.map(({ freq, gainDb, q }) => [freq, gainDb, q]));
      // What Studio reads back from the file.
      const html = await readFile(join(project.path, "index.html"), "utf8");
      const attribute = (name: string) =>
        JSON.parse(
          new RegExp(`id="music"[^>]*${name}='([^']*)'`).exec(html)![1]!,
        );
      expect(normalizeCarveSettings(attribute("data-fx-carve"))).toEqual(
        after.carve!,
      );
      expect(
        parseAudioFxChain(JSON.stringify(attribute("data-fx-chain"))).nodes.map(
          (node) => node.fromCarve ?? false,
        ),
      ).toEqual(after.fx.map((node) => node.carve ?? false));
      await stepMcp(client, project.id);
      expect(await music()).toEqual(before);
    } finally {
      await client.close();
      server.stop(true);
      await fixture.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "a whole dialogue track normalizes in one request, each clip measured on its own",
  async () => {
    const fixture = await timelineFixture();
    const { project } = fixture;
    // 100 half-second pieces of one voice, past the old 64-clip limit; every other one quieter.
    const count = 100;
    expect(
      Bun.spawnSync([
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        `aevalsrc='(0.05+0.15*mod(floor(t/0.5),2))*sin(2*PI*440*t)':d=${count / 2}:s=48000`,
        join(project.path, "voice.wav"),
      ]).exitCode,
    ).toBe(0);
    const ids = Array.from({ length: count }, (_, index) => `v${index}`);
    await writeFile(
      join(project.path, "index.html"),
      `<main data-composition-id="main" data-duration="${count / 2}" data-fps="30">${ids
        .map(
          (id, index) =>
            `<audio id="${id}" src="voice.wav" data-start="${index / 2}" data-duration="0.5" data-media-start="${index / 2}" data-track-index="0"></audio>`,
        )
        .join("")}</main>`,
    );
    try {
      const response = await fixture.request(
        `/projects/${project.id}/audio/loudness`,
        "POST",
        { clipIds: ids },
      );
      expect(response.status).toBe(200);
      const plan = z
        .object({
          commands: z.array(z.object({ clipId: z.string() })),
          clips: z.array(
            z.object({
              clipId: z.string(),
              measured: z.number(),
              reaches: z.number(),
            }),
          ),
        })
        .parse(await response.json());
      expect(plan.clips.map(({ clipId }) => clipId)).toEqual(ids);
      expect(plan.commands).toHaveLength(count);
      expect(plan.clips.every(({ reaches }) => reaches === -16)).toBe(true);
      // The quiet pieces measure about 12 dB under the loud ones.
      expect(plan.clips[0]!.measured - plan.clips[1]!.measured).toBeCloseTo(
        20 * Math.log10(0.05 / 0.2),
        0,
      );
    } finally {
      await fixture.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "pieces shorter than the loudness meter's window normalize like the rest of their take",
  async () => {
    const fixture = await timelineFixture();
    const { project } = fixture;
    expect(
      Bun.spawnSync([
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "aevalsrc='0.2*sin(2*PI*440*t)':d=4:s=48000",
        join(project.path, "voice.wav"),
      ]).exitCode,
    ).toBe(0);
    const pieces = [
      { id: "long", start: 0, frames: 60 },
      { id: "short", start: 60, frames: 10 },
      { id: "frame", start: 70, frames: 1 },
    ];
    await writeFile(
      join(project.path, "index.html"),
      `<main data-composition-id="main" data-duration="4" data-fps="30">${pieces
        .map(
          ({ id, start, frames }) =>
            `<audio id="${id}" src="voice.wav" data-start="${start / 30}" data-duration="${frames / 30}" data-media-start="${start / 30}" data-track-index="0"></audio>`,
        )
        .join("")}</main>`,
    );
    try {
      const response = await fixture.request(
        `/projects/${project.id}/audio/loudness`,
        "POST",
        { clipIds: pieces.map(({ id }) => id) },
      );
      expect(response.status).toBe(200);
      const { clips } = z
        .object({ clips: z.array(z.object({ measured: z.number() })) })
        .parse(await response.json());
      const [long, ...short] = clips.map(({ measured }) => measured);
      for (const measured of short)
        expect(Math.abs(measured - long!)).toBeLessThan(0.5);
    } finally {
      await fixture.close();
    }
  },
);

test("join refuses source-only differences and boundaries rounded to the same frame", async () => {
  const { request, project, files, close } = await timelineFixture();
  const api = `/projects/${project.id}`;
  try {
    const [left, right] = ["left", "right"].map(
      (id, index) =>
        `<video id="${id}" class="clip" src="source.mp4" muted style="position:absolute;inset:0" data-start="${index}" data-duration="1" data-track-index="0" data-media-start="${index}"></video>`,
    );
    for (const [stylesheet, incoming, reason] of [
      [
        "",
        right!.replace('class="clip"', 'class="clip filtered"'),
        "different classes",
      ],
      [
        "",
        right!.replace("inset:0", "inset:0;outline:9px solid red"),
        "different classes",
      ],
      ["", right, "source timing"],
      [
        "#right { outline: 9px solid red }",
        right,
        "targets one of the source elements by ID",
      ],
      [
        "video:nth-child(2) { outline: 9px solid red }",
        right,
        "styles that may depend on the cut",
      ],
    ] as const) {
      const outgoing =
        reason === "source timing"
          ? left!.replace('data-duration="1"', 'data-duration="0.99"')
          : left;
      const html = `<style>${stylesheet}</style><main data-composition-id="main" data-duration="2" data-fps="30">${outgoing}${incoming}</main>`;
      await writeFile(join(project.path, "index.html"), html);
      const initial = TimelineViewSchema.parse(
        await (await request(`${api}/timeline`)).json(),
      );
      expect(
        initial.timeline.clips.map(({ start, duration }) => [start, duration]),
      ).toEqual([
        [0, 30],
        [30, 30],
      ]);
      const saved = await request(`${api}/commands`, "POST", {
        expectedRevision: initial.revision,
        commands: [{ type: "join", from: "left", to: "right" }],
      });
      expect(saved.status).toBe(422);
      expect(await saved.json()).toMatchObject({
        code: "unsupported",
        error: expect.stringContaining(reason!),
      });
      expect((await files())[0]).toBe(html);
    }
  } finally {
    await close();
  }
});

test("a join sees the linked gain and volume points reset earlier in its batch", async () => {
  const { request, project, files, close } = await timelineFixture();
  const api = `/projects/${project.id}`;
  const read = async () =>
    TimelineViewSchema.parse(await (await request(`${api}/timeline`)).json());
  const send = async (commands: CommandInput[]) =>
    request(`${api}/commands`, "POST", {
      expectedRevision: (await read()).revision,
      commands,
    });
  try {
    const path = join(project.path, "index.html");
    const pieces = ["left", "right"].map((id, start) => {
      const placement = `src="source.mp4" data-link="${id}-link" data-start="${start}" data-duration="1" data-media-start="${start}"`;
      return {
        video: `<video id="${id}" ${placement} muted style="position:absolute;inset:0" data-track-index="0"></video>`,
        audio: `<audio id="mic-${id}" ${placement} data-track-index="1"></audio>`,
      };
    });
    const html = `<main data-composition-id="main" data-duration="2" data-fps="30">${pieces.map(({ video }) => video).join("")}${pieces.map(({ audio }) => audio).join("")}</main>`;
    await writeFile(path, html);
    const change = await send([
      {
        type: "setClip",
        clipId: "mic-right",
        volume: 10 ** (3 / 20),
        automation: {
          volume: [
            { frame: 0, gain: 1 },
            { frame: 15, gain: 0.5 },
          ],
        },
      },
    ]);
    expect(change.status, await change.text()).toBe(200);
    const before = await files();
    const joinCut = { type: "join", from: "left", to: "right" } as const;
    const refused = await send([
      { type: "setClip", clipId: "mic-right", automation: null },
      joinCut,
    ]);
    expect(refused.status).toBe(422);
    expect(await files()).toEqual(before);
    const result = await send([
      { type: "setClip", clipId: "mic-right", volume: null, automation: null },
      joinCut,
    ]);
    expect(result.status, await result.text()).toBe(200);
    const { timeline } = await read();
    expect(timeline.clips).toMatchObject([
      { id: "left", duration: 60 },
      { id: "mic-left", duration: 60, volume: null, automation: null },
    ]);
  } finally {
    await close();
  }
});

test("joining a managed razor restores linked keyframes, gain points, and outer fades", async () => {
  const { request, store, review, app, close } = await projectFixture();
  app.route("/api/cutroom", createTimelineRoutes(store, review));
  const project = await store.create({ name: "Join", duration: 4 });
  const source = join(project.path, "index.html");
  const api = `/projects/${project.id}`;
  const read = async () =>
    TimelineViewSchema.parse(await (await request(`${api}/timeline`)).json());
  const submit = async (commands: CommandInput[]) =>
    request(`${api}/commands`, "POST", {
      expectedRevision: (await read()).revision,
      commands,
    });
  const edit = async (commands: CommandInput[]) => {
    const response = await submit(commands);
    const body = await response.text();
    expect(response.status, body).toBe(200);
    return TimelineViewSchema.parse(JSON.parse(body)).timeline.clips;
  };
  try {
    const html = await readFile(source, "utf8");
    await writeFile(
      source,
      html.replace(
        /(<main[^>]*>)[\s\S]*<\/main>/,
        '$1<video id="picture" src="source.mp4" muted data-link="pair" style="position:absolute;inset:0" data-start="0" data-duration="4" data-track-index="0"></video><audio id="sound" src="source.mp4" data-link="pair" data-start="0" data-duration="4" data-track-index="1" data-fade-in="0.3" data-fade-out="0.4"></audio></main>',
      ),
    );
    const before = await edit([
      {
        type: "setKeyframe",
        clipId: "picture",
        property: "opacity",
        frame: 10,
        value: 0.5,
      },
      {
        type: "setKeyframe",
        clipId: "picture",
        property: "opacity",
        frame: 100,
        value: 0.9,
      },
      {
        type: "setClip",
        clipId: "sound",
        automation: {
          volume: [
            { frame: 0, gain: 1 },
            { frame: 90, gain: 0.5 },
          ],
        },
      },
    ]);
    const split = await edit([{ type: "split", at: 60, clipIds: ["picture"] }]);
    const right = split.find(
      ({ track, start }) => track === 0 && start === 60,
    )!;
    expect(
      await edit([{ type: "join", from: "picture", to: right.id }]),
    ).toEqual(before);

    const splitAgain = await edit([
      { type: "split", at: 60, clipIds: ["picture"] },
    ]);
    const nextPicture = splitAgain.find(
      ({ track, start }) => track === 0 && start === 60,
    )!;
    const nextSound = splitAgain.find(
      ({ track, start }) => track === 1 && start === 60,
    )!;
    await edit([{ type: "setClip", clipId: nextSound.id, fadeIn: 6 }]);
    const afterFade = await read();
    const refused = await submit([
      { type: "join", from: "picture", to: nextPicture.id },
    ]);
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({
      error: expect.stringContaining("a fade or transition at the cut"),
    });
    expect(await read()).toEqual(afterFade);
  } finally {
    await close();
  }
});

test("footage Cutroom placed joins back into one clip after a razor", async () => {
  const { request, store, review, app, close } = await projectFixture();
  app.route("/api/cutroom", createTimelineRoutes(store, review));
  const project = await store.create({ name: "Join placed", duration: 4 });
  const api = `/projects/${project.id}`;
  const edit = async (commands: CommandInput[]) => {
    const { revision } = TimelineViewSchema.parse(
      await (await request(`${api}/timeline`)).json(),
    );
    const response = await request(`${api}/commands`, "POST", {
      expectedRevision: revision,
      commands,
    });
    const body = await response.text();
    expect(response.status, body).toBe(200);
    return TimelineViewSchema.parse(JSON.parse(body)).timeline.clips;
  };
  try {
    await writeFile(join(project.path, "take.mp4"), "media");
    const placed = await edit([
      {
        type: "insert",
        track: 0,
        at: 0,
        clip: { id: "take", kind: "video", src: "take.mp4", duration: 120 },
      },
    ]);
    const split = await edit([{ type: "split", at: 60, clipIds: ["take"] }]);
    const right = split.find(({ start }) => start === 60)!;
    expect(await edit([{ type: "join", from: "take", to: right.id }])).toEqual(
      placed,
    );
  } finally {
    await close();
  }
});

test("a sped-up clip whose written source start falls between frames joins back after a razor", async () => {
  const { request, store, review, app, close } = await projectFixture();
  app.route("/api/cutroom", createTimelineRoutes(store, review));
  const project = await store.create({ name: "Join sped up" });
  const api = `/projects/${project.id}`;
  const edit = async (commands: CommandInput[]) => {
    const { revision } = TimelineViewSchema.parse(
      await (await request(`${api}/timeline`)).json(),
    );
    const response = await request(`${api}/commands`, "POST", {
      expectedRevision: revision,
      commands,
    });
    const body = await response.text();
    expect(response.status, body).toBe(200);
    return TimelineViewSchema.parse(JSON.parse(body)).timeline.clips;
  };
  try {
    await writeFile(join(project.path, "take.mp4"), "media");
    // At 2x a frame holds 1/15 s of source, so 0.5 s sits half a frame between two frames' starts.
    const html = `<!doctype html><html><body><main data-composition-id="main" data-width="1920" data-height="1080" data-fps="30" data-duration="4"><audio id="take" src="take.mp4" data-start="0" data-duration="4" data-track-index="0" data-media-start="0.5" data-playback-rate="2"></audio></main></body></html>`;
    await writeFile(join(project.path, "index.html"), html);
    const right = (
      await edit([{ type: "split", at: 17, clipIds: ["take"] }])
    ).find(({ start }) => start === 17)!;
    await edit([{ type: "join", from: "take", to: right.id }]);
    expect(await readFile(join(project.path, "index.html"), "utf8")).toBe(html);
  } finally {
    await close();
  }
});

test("ripple cuts scenes that play footage, however deep, and shortens the rest", async () => {
  const fixture = await timelineFixture();
  const { project } = fixture;
  const page = (id: string, body: string) =>
    `<main data-composition-id="${id}" data-duration="10" data-fps="30">\n${body}\n</main>\n`;
  const host = (id: string, src: string, track: number, extra = "") =>
    `  <div id="${id}" class="clip" data-composition-src="${src}" data-start="0" data-duration="10" data-track-index="${track}"${extra}></div>`;
  const video =
    '  <video id="shot" src="shot.mp4" data-start="0" data-duration="10" data-track-index="0"></video>';
  const card = '  <h1 id="words">Ada &lt;video&gt;</h1><!-- <video> -->';
  try {
    const html = page(
      "main",
      [
        host("footage", "Footage.html", 0),
        host("outer", "Outer.html", 1),
        host("sound", "Sound.html", 2),
        host("graphic", "Graphic.html", 3),
        host("missing", "Missing.html", 4),
        host(
          "versioned",
          "Graphic.html",
          5,
          ` data-cutroom-versions='${JSON.stringify([
            { name: "Card", src: "Graphic.html" },
            { name: "Take", src: "Footage.html" },
          ])}'`,
        ),
        '  <div id="shape" class="clip" data-start="0" data-duration="10" data-track-index="6"></div>',
        '  <div id="framed" class="clip" data-start="0" data-duration="10" data-track-index="7"><video src="shot.mp4" muted></video></div>',
        '  <div id="named" class="clip" data-start="0" data-duration="10" data-track-index="8"><video src="shot.mp4" muted></video><p>Ada</p></div>',
        '  <div id="whoosh" class="clip" data-start="0" data-duration="10" data-track-index="9"><audio src="bed.wav"></audio><p>Ada</p></div>',
      ].join("\n"),
    );
    const files = {
      "index.html": html,
      "Footage.html": page("footage", `${video}\n${card}`),
      "Outer.html": page("outer", host("inner", "Footage.html", 0)),
      "Sound.html": page(
        "sound",
        '  <audio id="bed" src="bed.wav" data-start="0" data-duration="10" data-track-index="0"></audio>',
      ),
      "Graphic.html": page("graphic", card),
    };
    for (const [name, content] of Object.entries(files))
      await writeFile(join(project.path, name), content);
    const base = `/projects/${project.id}`;
    const pieces = ({ timeline }: { timeline: Timeline }, src: string) =>
      timeline.clips
        .filter((clip) => clip.src === src && clip.track < 5)
        .map(({ start, duration, mediaStart }) => [
          start,
          duration,
          mediaStart,
        ]);
    const cut = async (commands: CommandInput[]) => {
      const before = TimelineViewSchema.parse(
        await (await fixture.request(`${base}/timeline`)).json(),
      );
      const response = await fixture.request(`${base}/commands`, "POST", {
        expectedRevision: before.revision,
        commands,
      });
      expect(response.status).toBe(200);
      const after = TimelineViewSchema.parse(await response.json());
      // The editor applies the same commands to the timeline it was sent before the server answers.
      const shown = applyAll(
        before.timeline,
        commands.map((command) => CommandSchema.parse(command)),
        { composition: "index.html" },
      );
      const layout = ({ clips }: Timeline) =>
        clips
          .map(
            ({ track, src, start, duration, mediaStart }) =>
              `${track} ${start} ${duration} ${mediaStart} ${src}`,
          )
          .sort();
      expect(layout(shown)).toEqual(layout(after.timeline));
      expect(
        (await fixture.request(`${base}/history/undo`, "POST")).status,
      ).toBe(200);
      for (const [name, content] of Object.entries(files))
        expect(await readFile(join(project.path, name), "utf8")).toBe(content);
      return after;
    };

    const one = await cut([
      { type: "removeRange", from: 60, to: 90, ripple: true },
    ]);
    for (const src of ["Footage.html", "Outer.html", "Sound.html"])
      expect(pieces(one, src)).toEqual([
        [0, 60, 0],
        [60, 210, 3],
      ]);
    for (const src of ["Graphic.html", "Missing.html"])
      expect(pieces(one, src)).toEqual([[0, 270, 0]]);
    const onTrack = (track: number) =>
      one.timeline.clips
        .filter((clip) => clip.track === track)
        .map(({ start, duration }) => [start, duration]);
    for (const track of [6, 9]) expect(onTrack(track)).toEqual([[0, 270]]);
    for (const track of [7, 8])
      expect(onTrack(track)).toEqual([
        [0, 60],
        [60, 210],
      ]);

    const two = await cut([
      {
        type: "removeRanges",
        ranges: [
          { from: 30, to: 60 },
          { from: 120, to: 150 },
        ],
        ripple: true,
      },
    ]);
    expect(pieces(two, "Outer.html")).toEqual([
      [0, 30, 0],
      [30, 60, 2],
      [90, 150, 5],
    ]);
    expect(pieces(two, "Graphic.html")).toEqual([[0, 240, 0]]);

    // The version showing when the cut is made decides.
    const switched = await cut([
      { type: "setVersion", clipId: "versioned", version: 1 },
      { type: "removeRange", from: 60, to: 90, ripple: true },
    ]);
    expect(
      switched.timeline.clips
        .filter(({ track }) => track === 5)
        .map(({ start, duration, mediaStart }) => [
          start,
          duration,
          mediaStart,
        ]),
    ).toEqual([
      [0, 60, 0],
      [60, 210, 3],
    ]);
  } finally {
    await fixture.close();
  }
});

test("a range delete's change row reads as one edit at its In point", async () => {
  const fixture = await timelineFixture();
  const { project } = fixture;
  try {
    await writeFile(
      join(project.path, "index.html"),
      `<main data-composition-id="main" data-duration="10" data-fps="30">
  <video id="talk" src="talk.mp4" data-link="lk" data-start="0" data-duration="10" data-track-index="0"></video>
  <audio id="talk-sound" src="talk.mp4" data-link="lk" data-start="0" data-duration="10" data-track-index="1"></audio>
  <audio id="music" src="music.wav" data-start="0" data-duration="10" data-track-index="2"></audio>
</main>
`,
    );
    const base = `/projects/${project.id}`;
    const before = TimelineViewSchema.parse(
      await (await fixture.request(`${base}/timeline`)).json(),
    );
    // What Shift+X sends with In at 3 s and Out at 4 s.
    const edit = await fixture.request(`${base}/commands`, "POST", {
      expectedRevision: before.revision,
      commands: [
        { type: "removeRange", from: 90, to: 120, ripple: true },
        { type: "setRange", in: null, out: null },
      ],
    });
    expect(edit.status).toBe(200);
    const after = TimelineViewSchema.parse(await edit.json());
    // The history entry, and so an undo refusal, names the delete alone.
    const history = z
      .object({ entries: z.array(z.object({ label: z.string() })) })
      .parse(await (await fixture.request(`${base}/history`)).json());
    expect(history.entries.at(-1)?.label).toBe(
      "Ripple deleted 1 s at 00:00:03:00",
    );
    const { rows } = z
      .object({ rows: z.array(z.looseObject({})) })
      .parse(
        await (
          await fixture.request(
            `${base}/timeline/changes?composition=index.html`,
            "POST",
            { view: "inspector" },
          )
        ).json(),
      );
    const picture = after.timeline.clips.find(
      (clip) => clip.track === 0 && clip.start === 90,
    );
    expect(rows).toEqual([
      expect.objectContaining({
        label: "Ripple deleted 1 s at 00:00:03:00",
        more: null,
        frame: 90,
        revealClipId: picture?.id,
      }),
    ]);
  } finally {
    await fixture.close();
  }
});

test("one edit can insert a clip and change it, saving what two edits would", async () => {
  const { request, store, review, app, close } = await projectFixture();
  app.route("/api/cutroom", createTimelineRoutes(store, review));
  const saved = async (...batches: CommandInput[][]) => {
    const project = await store.create({ name: "Place and set", duration: 8 });
    const api = `/projects/${project.id}`;
    await writeFile(join(project.path, "take.mp4"), "media");
    await writeFile(
      join(project.path, "card.html"),
      `<template><div data-composition-id="card" data-width="1920" data-height="1080">Card</div></template>`,
    );
    const read = async () =>
      TimelineViewSchema.parse(await (await request(`${api}/timeline`)).json());
    for (const commands of batches) {
      const response = await request(`${api}/commands`, "POST", {
        expectedRevision: (await read()).revision,
        commands,
      });
      expect(response.status, await response.text()).toBe(200);
    }
    return (await read()).timeline.clips;
  };
  const inserts: CommandInput[] = [
    {
      type: "insert",
      track: 0,
      at: 0,
      clip: { id: "take", kind: "video", src: "take.mp4", duration: 120 },
      linkedAudio: { id: "sound" },
    },
    {
      type: "insert",
      track: 2,
      at: 0,
      clip: {
        id: "card",
        kind: "composition",
        src: "card.html",
        duration: 60,
      },
    },
    {
      type: "insert",
      track: 2,
      at: 90,
      clip: { id: "name", kind: "title", text: "Ada", duration: 60 },
    },
  ];
  const fade = {
    opacity: [
      { frame: 0, value: 0, ease: "linear" as const },
      { frame: 20, value: 1, ease: "linear" as const },
    ],
  };
  const changes: CommandInput[] = [
    {
      type: "setClip",
      clipId: "take",
      grade: { adjust: { exposure: 0.3 } },
    },
    { type: "setTiming", clipId: "take", playbackRate: 2 },
    {
      type: "setClip",
      clipId: "sound",
      automation: {
        volume: [
          { frame: 0, gain: 1 },
          { frame: 30, gain: 0.5 },
        ],
      },
      fx: [{ type: "limiter" }],
    },
    {
      type: "setClip",
      clipId: "card",
      x: 40,
      scaleX: 0.5,
      scaleY: 0.5,
      keyframes: fade,
    },
    { type: "trim", clipId: "card", edge: "start", to: 10 },
    { type: "setClip", clipId: "name", keyframes: fade },
  ];
  try {
    const together = await saved([...inserts, ...changes]);
    const clip = (id: string) => together.find((item) => item.id === id)!;
    expect(clip("take")).toMatchObject({ playbackRate: 2, duration: 60 });
    expect(clip("take").grade?.adjust?.exposure).toBe(0.3);
    expect(clip("card")).toMatchObject({ x: 40, scaleX: 0.5, start: 10 });
    const stable = (clips: typeof together) =>
      JSON.stringify(clips, (key, value: unknown) =>
        key === "fx" ? (value as object[]).length : value,
      );
    expect(stable(together)).toBe(stable(await saved(inserts, changes)));
  } finally {
    await close();
  }
});

test("what a clip holds moves with it: starts, ends and the part of a file that plays", async () => {
  const fixture = await timelineFixture();
  try {
    const file = join(fixture.project.path, "index.html");
    const base = `/projects/${fixture.project.id}`;
    const html = `<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="180" data-fps="30" data-duration="10">
<div class="clip" data-start="0" data-duration="8" data-track-index="0"><p data-start="4" data-duration="2"></p><p data-start="4" data-end="6"></p><p data-start="0" data-duration="0.5"></p><video src="talk.mp4" muted data-duration="8"></video><div data-composition-id="card" data-start="5"><b data-start="1" data-duration="1"></b></div></div>
</main></body></html>`;
    await writeFile(join(fixture.project.path, "talk.mp4"), "media");
    await writeFile(file, html);
    const edit = async (command: CommandInput) => {
      const { revision } = TimelineViewSchema.parse(
        await (await fixture.request(`${base}/timeline`)).json(),
      );
      const response = await fixture.request(`${base}/commands`, "POST", {
        expectedRevision: revision,
        commands: [command],
      });
      expect(response.status, await response.clone().text()).toBe(200);
      return (await readFile(file, "utf8")).split('<div class="clip"').at(-1)!;
    };
    const second = await edit({
      type: "removeRange",
      from: 60,
      to: 90,
      ripple: true,
    });
    expect(second).toContain('<p data-start="3" data-duration="2">');
    expect(second).toContain('<p data-start="3" data-end="5">');
    expect(second).toContain(
      '<p data-start="0" data-duration="0.5" data-hidden="">',
    );
    expect(second).toContain(
      '<video src="talk.mp4" muted data-duration="7" data-start="0" data-media-start="1">',
    );
    expect(second).toContain(
      '<div data-composition-id="card" data-start="4"><b data-start="1" data-duration="1">',
    );
    expect(
      (await fixture.request(`${base}/history/undo`, "POST", {})).status,
    ).toBe(200);
    expect(await readFile(file, "utf8")).toBe(html);
  } finally {
    await fixture.close();
  }
});

test("a clip that holds sound is not cut in two, and a pasted copy plays it at the new time", async () => {
  const fixture = await timelineFixture();
  try {
    const file = join(fixture.project.path, "index.html");
    const base = `/projects/${fixture.project.id}`;
    const clip = (inner: string, index: number) =>
      `<div id="card-${index}" class="clip" data-start="0" data-duration="8" data-track-index="${index}">${inner}</div>`;
    const html = `<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="180" data-fps="30" data-duration="10">
${clip('<audio src="talk.mp4" data-start="0" data-duration="8"></audio>', 0)}
${clip('<video src="talk.mp4" muted></video>', 1)}
</main></body></html>`;
    await writeFile(join(fixture.project.path, "talk.mp4"), "media");
    await writeFile(file, html);
    const razor = async (id: string) => {
      const { revision } = TimelineViewSchema.parse(
        await (await fixture.request(`${base}/timeline`)).json(),
      );
      return fixture.request(`${base}/commands`, "POST", {
        expectedRevision: revision,
        commands: [{ type: "split", clipIds: [id], at: 90 }],
      });
    };
    const refused = await razor("card-0");
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({
      error: expect.stringContaining("It holds sound"),
    });
    expect(await readFile(file, "utf8")).toBe(html);
    const { revision } = TimelineViewSchema.parse(
      await (await fixture.request(`${base}/timeline`)).json(),
    );
    const copied = ClipboardSchema.parse(
      await (
        await fixture.request(`${base}/timeline/copy`, "POST", {
          expectedRevision: revision,
          clipIds: ["card-0"],
        })
      ).json(),
    );
    const pasted = await fixture.request(`${base}/commands`, "POST", {
      expectedRevision: revision,
      commands: [
        {
          type: "paste",
          clipboardId: copied.id,
          at: 300,
          mode: "overwrite",
        },
      ],
    });
    expect(pasted.status, await pasted.clone().text()).toBe(200);
    const sounds = (await readFile(file, "utf8")).match(/<audio[^>]*>/g);
    expect(sounds).toEqual([
      '<audio src="talk.mp4" data-start="0" data-duration="8">',
      '<audio src="talk.mp4" data-start="10" data-duration="8">',
    ]);
    expect((await razor("card-1")).status).toBe(200);
  } finally {
    await fixture.close();
  }
});

test("times inside a clip move with it on a page without a script", async () => {
  const fixture = await timelineFixture();
  try {
    const file = join(fixture.project.path, "index.html");
    const base = `/projects/${fixture.project.id}`;
    const html = `<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="180" data-fps="30" data-duration="10">
<div id="card" class="clip" data-start="0" data-duration="4" data-track-index="0"><p data-start="1" data-duration="2"></p></div>
</main></body></html>`;
    await writeFile(file, html);
    const { revision } = TimelineViewSchema.parse(
      await (await fixture.request(`${base}/timeline`)).json(),
    );
    const moved = await fixture.request(`${base}/commands`, "POST", {
      expectedRevision: revision,
      commands: [{ type: "move", clipIds: ["card"], by: 30 }],
    });
    expect(moved.status, await moved.clone().text()).toBe(200);
    expect(await readFile(file, "utf8")).toContain(
      '<p data-start="2" data-duration="2">',
    );
  } finally {
    await fixture.close();
  }
});
