import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { applyAll, TimelineError } from "../src/shared/timeline/apply";
import { editLabel } from "../src/shared/timeline/labels";
import {
  AudioTrackRoleSchema,
  CommandSchema,
  TimelineSettingsSchema,
  audioTrackRoles,
  emptyTimelineSettings,
} from "../src/shared/timeline/schema";
import { newTrack } from "../src/shared/timeline/tracks";
import { createMcpServer } from "../src/server/mcp/server";
import { fraction } from "../src/shared/timeline/piece";
import type { MediaFacts } from "../src/server/resolve/probe";
import { planResolveTimeline } from "../src/server/resolve/plan";
import {
  parseComposition,
  patchComposition,
  settingsOf,
} from "../src/server/timeline/composition";
import { createProjectRoutes } from "../src/server/projects/routes";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { projectFixture } from "./project-fixture";

const source = `<!DOCTYPE html>
<html><body><main data-composition-id="main" data-width="1920" data-height="1080" data-fps="30" data-duration="4">
  <video id="picture" src="picture.mp4" data-start="0" data-duration="2" data-track-index="0" data-link="shot-1"></video>
  <audio id="voice" src="voice.wav" data-start="0" data-duration="2" data-track-index="1" data-link="shot-1"></audio>
  <audio id="music" src="music.wav" data-start="0" data-duration="4" data-track-index="2"></audio>
</main></body></html>`;

test("audio track roles validate cleanly and normalize null in sidecar settings", () => {
  expect(audioTrackRoles).toEqual([
    "dialogue",
    "voiceover",
    "music",
    "effects",
  ]);
  for (const role of audioTrackRoles)
    expect(AudioTrackRoleSchema.parse(role)).toBe(role);
  expect(() => AudioTrackRoleSchema.parse("narration")).toThrow();

  const parsed = TimelineSettingsSchema.parse({
    tracks: [
      { ...newTrack(0, "video"), role: "effects" },
      { ...newTrack(1, "audio"), role: "dialogue" },
      { ...newTrack(2, "audio"), role: null },
    ],
    markers: [],
    range: { in: null, out: null },
  });
  expect(parsed.tracks[0]?.role).toBeUndefined();
  expect("role" in parsed.tracks[0]!).toBe(false);
  expect(parsed.tracks[1]?.role).toBe("dialogue");
  expect("role" in parsed.tracks[2]!).toBe(false);
});

test("setTrack applies, clears, labels, and refuses audio roles on video tracks", () => {
  let parsed = parseComposition(source, emptyTimelineSettings());
  const setRole = CommandSchema.parse({
    type: "setTrack",
    index: 2,
    role: "music",
  });
  expect(editLabel([setRole], parsed.timeline, "Track role", "done")).toBe(
    "Set track role to Music on A2",
  );
  const withMusic = applyAll(parsed.timeline, [setRole]);
  expect(withMusic.tracks.find((track) => track.index === 2)?.role).toBe(
    "music",
  );

  // Round-trip through composition HTML and settings.
  const html = patchComposition(parsed, withMusic, new Map());
  parsed = parseComposition(html, settingsOf(withMusic));
  expect(parsed.timeline).toEqual(withMusic);

  // Clearing with null returns the track to auto (role omitted).
  const clearRole = CommandSchema.parse({
    type: "setTrack",
    index: 2,
    role: null,
  });
  expect(editLabel([clearRole], parsed.timeline, "Track role", "done")).toBe(
    "Cleared track role on A2",
  );
  const cleared = applyAll(parsed.timeline, [clearRole]);
  const track2 = cleared.tracks.find((track) => track.index === 2)!;
  expect(track2.role).toBeUndefined();
  expect("role" in track2).toBe(false);

  // Video track refuses non-null role with track_kind.
  expect(() =>
    applyAll(parsed.timeline, [
      CommandSchema.parse({ type: "setTrack", index: 0, role: "dialogue" }),
    ]),
  ).toThrow(TimelineError);
  try {
    applyAll(parsed.timeline, [
      CommandSchema.parse({ type: "setTrack", index: 0, role: "dialogue" }),
    ]);
  } catch (error) {
    expect(error).toBeInstanceOf(TimelineError);
    expect((error as TimelineError).code).toBe("track_kind");
  }

  // Changing an empty audio track with a role to video drops the role.
  const emptyAudio = applyAll(parsed.timeline, [
    CommandSchema.parse({
      type: "setTrack",
      index: 3,
      kind: "audio",
      role: "effects",
    }),
  ]);
  expect(emptyAudio.tracks.find((track) => track.index === 3)?.role).toBe(
    "effects",
  );
  const asVideo = applyAll(emptyAudio, [
    CommandSchema.parse({ type: "setTrack", index: 3, kind: "video" }),
  ]);
  expect(
    asVideo.tracks.find((track) => track.index === 3)?.role,
  ).toBeUndefined();
});

test("track role survives cutroom.json save, reload, undo/redo, and MCP read/edit", async () => {
  const f = await projectFixture();
  f.app.route("/api/cutroom", createProjectRoutes(f.store, f.review));
  f.app.route("/api/cutroom", createTimelineRoutes(f.store, f.review));
  const project = await f.store.create({ name: "Roles" });
  await writeFile(join(project.path, "index.html"), source);

  const server = createMcpServer({
    fetch: (url, init) => f.app.request(url, init),
  });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);

  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { type: string; text?: string }[])[0]?.text;
    return {
      isError: Boolean(result.isError),
      text,
      data:
        !result.isError && text
          ? (JSON.parse(text) as Record<string, unknown>)
          : null,
    };
  };

  try {
    const initial = await call("timeline_read", { projectId: project.id });
    expect(initial.isError).toBe(false);
    const revision1 = z.string().parse(initial.data?.revision);

    // Set role to music via MCP timeline_edit.
    const edited = await call("timeline_edit", {
      projectId: project.id,
      expectedRevision: revision1,
      commands: [{ type: "setTrack", index: 2, role: "music" }],
      replyFormat: "compact",
    });
    expect(edited.isError, edited.text).toBe(false);
    expect(
      (edited.data?.changes as { tracks?: { changed?: unknown[] } })?.tracks
        ?.changed,
    ).toEqual([{ index: 2, role: "music" }]);

    // Verify cutroom.json persisted the role on disk.
    const sidecar = JSON.parse(
      await readFile(join(project.path, "cutroom.json"), "utf8"),
    ) as {
      timelines: Record<string, { tracks: { index: number; role?: string }[] }>;
    };
    expect(
      sidecar.timelines["index.html"]?.tracks.find((track) => track.index === 2)
        ?.role,
    ).toBe("music");

    // Verify timeline_read returns the role.
    const afterSet = await call("timeline_read", { projectId: project.id });
    const tracksAfterSet = (
      afterSet.data?.timeline as { tracks: { index: number; role?: string }[] }
    ).tracks;
    expect(tracksAfterSet.find((track) => track.index === 2)?.role).toBe(
      "music",
    );

    // Owner edit + undo + redo verifies history round-trip on cutroom.json.
    const ownerEdit = await f.app.request(
      `/api/cutroom/projects/${project.id}/commands`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedRevision: z.string().parse(afterSet.data?.revision),
          commands: [{ type: "setTrack", index: 1, role: "dialogue" }],
        }),
      },
    );
    expect(ownerEdit.ok, await ownerEdit.text()).toBe(true);
    const afterOwnerSet = await call("timeline_read", {
      projectId: project.id,
    });
    expect(
      (
        afterOwnerSet.data?.timeline as {
          tracks: { index: number; role?: string }[];
        }
      ).tracks.find((track) => track.index === 1)?.role,
    ).toBe("dialogue");

    const undo = await f.app.request(
      `/api/cutroom/projects/${project.id}/history/undo`,
      { method: "POST" },
    );
    expect(undo.ok, await undo.text()).toBe(true);
    const afterUndo = await call("timeline_read", { projectId: project.id });
    expect(
      (
        afterUndo.data?.timeline as {
          tracks: { index: number; role?: string }[];
        }
      ).tracks.find((track) => track.index === 1)?.role,
    ).toBeUndefined();

    const redo = await f.app.request(
      `/api/cutroom/projects/${project.id}/history/redo`,
      { method: "POST" },
    );
    expect(redo.ok, await redo.text()).toBe(true);
    const afterRedo = await call("timeline_read", { projectId: project.id });
    const revisionAfterRedo = z.string().parse(afterRedo.data?.revision);
    expect(
      (
        afterRedo.data?.timeline as {
          tracks: { index: number; role?: string }[];
        }
      ).tracks.find((track) => track.index === 1)?.role,
    ).toBe("dialogue");

    // Clear role with null via MCP and verify diff reports role: null.
    const cleared = await call("timeline_edit", {
      projectId: project.id,
      expectedRevision: revisionAfterRedo,
      commands: [{ type: "setTrack", index: 2, role: null }],
      replyFormat: "compact",
    });
    expect(cleared.isError, cleared.text).toBe(false);
    expect(
      (cleared.data?.changes as { tracks?: { changed?: unknown[] } })?.tracks
        ?.changed,
    ).toEqual([{ index: 2, role: null }]);

    // Video track role is refused through MCP.
    const revisionAfterClear = z.string().parse(cleared.data?.revision);
    const refused = await call("timeline_edit", {
      projectId: project.id,
      expectedRevision: revisionAfterClear,
      commands: [{ type: "setTrack", index: 0, role: "dialogue" }],
    });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("Track role requires an audio track");
  } finally {
    await Promise.all([client.close(), server.close()]);
    await f.close();
  }
});

test("Resolve FCPXML export maps audio track roles and preserves dialogue fallback when unset", () => {
  const html = `<!DOCTYPE html>
  <html><body><main data-composition-id="main" data-width="1920" data-height="1080" data-fps="30" data-duration="2">
    <video id="pic" src="pic.mp4" data-start="0" data-duration="2" data-track-index="0" data-link="g1"></video>
    <audio id="linked-vo" src="vo.wav" data-start="0" data-duration="2" data-track-index="1" data-link="g1"></audio>
    <audio id="bed" src="bed.wav" data-start="0" data-duration="2" data-track-index="2"></audio>
    <audio id="sfx" src="sfx.wav" data-start="0" data-duration="2" data-track-index="3"></audio>
    <audio id="auto-sound" src="auto.wav" data-start="0" data-duration="2" data-track-index="4"></audio>
  </main></body></html>`;
  const settings = TimelineSettingsSchema.parse({
    tracks: [
      { ...newTrack(0, "video"), role: "effects" },
      { ...newTrack(1, "audio"), role: "voiceover" },
      { ...newTrack(2, "audio"), role: "music" },
      { ...newTrack(3, "audio"), role: "effects" },
      { ...newTrack(4, "audio") },
    ],
    markers: [],
    range: { in: null, out: null },
  });
  const { timeline } = parseComposition(html, settings);
  const audioFacts = (path: string): MediaFacts => ({
    path,
    duration: 2,
    video: null,
    audio: { sampleRate: 48000, channels: 2, codec: "pcm_s16le" },
  });
  const videoFacts = (path: string): MediaFacts => ({
    path,
    duration: 2,
    video: {
      width: 1920,
      height: 1080,
      rate: { num: 30, den: 1 },
      pictures: { origin: fraction(0n), rate: { num: 30, den: 1 }, count: 60n },
      timecode: 0,
    },
    audio: { sampleRate: 48000, channels: 2, codec: "pcm_s16le" },
  });
  const plan = planResolveTimeline({
    name: "Roles",
    timeline,
    size: { width: 1920, height: 1080 },
    media: new Map([
      ["pic", { kind: "file", facts: videoFacts("/tmp/pic.mp4") }],
      ["linked-vo", { kind: "file", facts: audioFacts("/tmp/vo.wav") }],
      ["bed", { kind: "file", facts: audioFacts("/tmp/bed.wav") }],
      ["sfx", { kind: "file", facts: audioFacts("/tmp/sfx.wav") }],
      ["auto-sound", { kind: "file", facts: audioFacts("/tmp/auto.wav") }],
    ]),
  });
  // Video track roles in saved settings are stripped so embedded video audio defaults to "dialogue".
  expect(plan.fcpxml).toMatch(/<audio ref="r3"[^>]*role="dialogue"/);
  // Linked sound uses <audio role="dialogue.voiceover">
  expect(plan.fcpxml).toContain('role="dialogue.voiceover"');
  // Loose sound clips use <asset-clip audioRole="...">
  expect(plan.fcpxml).toMatch(/name="bed\.wav"[^>]*audioRole="music"/);
  expect(plan.fcpxml).toMatch(/name="sfx\.wav"[^>]*audioRole="effects"/);
  // Unset track role preserves default "dialogue"
  expect(plan.fcpxml).toMatch(/name="auto\.wav"[^>]*audioRole="dialogue"/);
});
