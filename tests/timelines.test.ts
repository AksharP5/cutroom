import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdir,
  readFile,
  rename,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { CaptionsViewSchema } from "../src/shared/captions";
import { ProjectDocumentSchema, TranscriptSchema } from "../src/shared/project";
import type { Project } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { createCaptionRoutes } from "../src/server/captions/routes";
import { createHyperframesApi } from "../src/server/hyperframes/api";
import { createMcpHttpHandler } from "../src/server/mcp/server";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { createTranscriptService } from "../src/server/transcript/service";
import {
  affectedCompositions,
  playedCompositions,
} from "../src/server/projects/sceneSources";
import { compositionsAffectedBy } from "@hyperframes/studio-server";
import { projectFixture } from "./project-fixture";

const source = `<!doctype html><html><head></head><body><main data-composition-id="main" data-width="1920" data-height="1080" data-duration="12"><video id="talk" class="clip" src="talk.mp4" data-start="0" data-duration="12" data-track-index="0"></video></main></body></html>`;
const words = [
  { id: "w1", text: "Make", start: 1, end: 1.4 },
  { id: "w2", text: "room", start: 1.5, end: 2 },
  { id: "w3", text: "now.", start: 2.1, end: 2.6 },
  { id: "w4", text: "Cut", start: 4, end: 4.5 },
  { id: "w5", text: "this", start: 4.6, end: 5 },
  { id: "w6", text: "Keep", start: 7, end: 7.4 },
  { id: "w7", text: "going", start: 7.5, end: 8 },
];
const DuplicateSchema = z.object({
  composition: z.string(),
  historyId: z.string(),
});

let fixture: Awaited<ReturnType<typeof projectFixture>>;
let project: Project;
const at = (path: string) => join(project.path, path);
const text = (path: string) => readFile(at(path), "utf8");
const exists = (path: string) => Bun.file(at(path)).exists();
const json = async (path: string, method = "GET", body?: unknown) => {
  const response = await fixture.request(
    `/projects/${project.id}${path}`,
    method,
    body,
  );
  const text = await response.text();
  expect(response.ok, text).toBe(true);
  return JSON.parse(text) as unknown;
};
const document = async () =>
  ProjectDocumentSchema.parse(JSON.parse(await text("cutroom.json")));
const duplicate = async (body: { composition?: string; name?: string }) =>
  DuplicateSchema.parse(await json("/timelines/duplicate", "POST", body));

beforeEach(async () => {
  fixture = await projectFixture();
  const timeline = createTimelineRoutes(fixture.store, fixture.review);
  fixture.app.route("/api/cutroom", timeline);
  fixture.app.route(
    "/api/cutroom",
    createCaptionRoutes(
      fixture.store,
      fixture.review,
      createTranscriptService(fixture.store, fixture.editInWindow),
      timeline.editInWindow,
    ),
  );
  project = await fixture.store.create({ name: "Interview" });
  await writeFile(at("index.html"), source);
  await writeFile(at("talk.mp4"), "not decoded in this test");
});
afterEach(() => fixture.close());

test("importing a script again in a duplicate replaces the words in every file of its split captions", async () => {
  const transcript = TranscriptSchema.parse(
    await json("/transcripts/import", "POST", {
      mediaPath: "talk.mp4",
      words,
    }),
  );
  const { clipId } = CaptionsViewSchema.parse(
    await json("/captions", "POST", {
      action: "generate",
      transcriptId: transcript.id,
    }),
  );
  await json("/captions", "POST", {
    action: "word",
    transcriptId: transcript.id,
    wordId: "w6",
    text: "Keeps",
  });
  const { revision } = TimelineViewSchema.parse(await json("/timeline"));
  await json("/commands", "POST", {
    expectedRevision: revision,
    commands: [{ type: "split", at: 180, clipIds: [clipId] }],
  });
  const copy = await duplicate({ composition: "index.html" });
  const captionsOf = async (composition: string) =>
    Promise.all(
      [
        ...(await text(composition)).matchAll(
          /data-composition-src="([^"]+)"/g,
        ),
      ].map(([, file]) => text(file!)),
    );
  const copied = await captionsOf(copy.composition);
  expect(copied).toHaveLength(2);
  expect(new Set(copied).size).toBe(2);

  // New words a second later; the copy's pieces must follow them as the original's do.
  const retranscribed = words.map((word) => ({
    ...word,
    text: word.text.toLowerCase(),
    start: word.start + 1,
    end: word.end + 1,
  }));
  const reimport = async (sourceFile: string) =>
    (await json("/transcripts/import", "POST", {
      sourceFile,
      mediaPath: "talk.mp4",
      words: retranscribed,
    })) as { id: string; captionCorrectionsCleared: number };
  const original = await reimport("index.html");
  const replaced = await reimport(copy.composition);
  expect(replaced.captionCorrectionsCleared).toBe(1);
  const pieces = async (composition: string) =>
    [
      ...(await text(composition)).matchAll(
        /<[^>]*data-track-kind="captions"[^>]*>/g,
      ),
    ].map(([host]) =>
      ["data-start", "data-duration", "data-playback-start"].map(
        (name) => host.match(new RegExp(`${name}="([^"]*)"`))?.[1] ?? null,
      ),
    );
  expect(await pieces(copy.composition)).toEqual(await pieces("index.html"));
  expect((await pieces("index.html"))[0]![0]).toBe("2");
  const shape = (html: string) =>
    html
      .replaceAll(original.id, "transcript")
      .replaceAll(replaced.id, "transcript")
      .replace(/captions(-\d+)?(?=[-"])/g, "captions");
  const [expected] = (await captionsOf("index.html")).map(shape);
  const copiedFiles = (await captionsOf(copy.composition)).map(shape);
  expect(copiedFiles).toEqual([expected!, expected!]);
  expect(expected).toContain("make");
  expect(expected).not.toContain("Keeps");
});

test("a Script cut in a duplicate retimes every file of its split captions, as in the original", async () => {
  const transcript = TranscriptSchema.parse(
    await json("/transcripts/import", "POST", {
      mediaPath: "talk.mp4",
      words,
    }),
  );
  const { clipId } = CaptionsViewSchema.parse(
    await json("/captions", "POST", {
      action: "generate",
      transcriptId: transcript.id,
    }),
  );
  const { revision } = TimelineViewSchema.parse(await json("/timeline"));
  await json("/commands", "POST", {
    expectedRevision: revision,
    commands: [{ type: "split", at: 180, clipIds: [clipId] }],
  });
  const copy = await duplicate({ composition: "index.html" });
  const copied = (await document()).transcripts.find(
    (item) => item.sourceFile === copy.composition,
  )!;
  const captionsOf = async (composition: string) =>
    Promise.all(
      [
        ...(await text(composition)).matchAll(
          /data-composition-src="([^"]+)"/g,
        ),
      ].map(([, file]) => text(file!)),
    );
  const pieces = async (composition: string) =>
    [
      ...(await text(composition)).matchAll(
        /<[^>]*data-track-kind="captions"[^>]*>/g,
      ),
    ].map(([host]) =>
      ["data-start", "data-duration", "data-playback-start"].map(
        (name) => host.match(new RegExp(`${name}="([^"]*)"`))?.[1] ?? null,
      ),
    );
  // A word corrected by hand in the file of the second piece stays corrected, as in the original.
  const files = async (composition: string) =>
    [
      ...(await text(composition)).matchAll(/data-composition-src="([^"]+)"/g),
    ].map(([, file]) => file!);
  for (const file of [
    (await files("index.html"))[0]!,
    (await files(copy.composition))[1]!,
  ])
    await writeFile(at(file), (await text(file)).replace(">going<", ">GOING<"));
  await json(`/transcripts/${transcript.id}/cuts`, "POST", {
    wordIds: ["w6"],
    action: "cut",
  });
  const uncut = [
    await text(copy.composition),
    ...(await captionsOf(copy.composition)),
  ];
  await json(`/transcripts/${copied.id}/cuts`, "POST", {
    wordIds: ["w6"],
    action: "cut",
  });
  expect(await pieces(copy.composition)).toEqual(await pieces("index.html"));
  const shape = (html: string) =>
    html
      .replaceAll(transcript.id, "transcript")
      .replace(/captions(-\d+)?(?=[-"])/g, "captions");
  const [expected] = (await captionsOf("index.html")).map(shape);
  expect(expected).not.toContain(">Keep<");
  expect(expected).toContain(">GOING<");
  const copiedFiles = (await captionsOf(copy.composition)).map((html) =>
    shape(html.replaceAll(copied.id, "transcript")),
  );
  expect(copiedFiles).toEqual([expected!, expected!]);

  await json("/history/undo", "POST");
  expect([
    await text(copy.composition),
    ...(await captionsOf(copy.composition)),
  ]).toEqual(uncut);
});

test("a duplicate is one undo step that copies the timeline's settings, and gives its script and captions new ids", async () => {
  const transcript = TranscriptSchema.parse(
    await json("/transcripts/import", "POST", {
      mediaPath: "talk.mp4",
      words,
    }),
  );
  const captions = CaptionsViewSchema.parse(
    await json("/captions", "POST", {
      action: "generate",
      transcriptId: transcript.id,
    }),
  );
  await json(`/transcripts/${transcript.id}/cuts`, "POST", {
    wordIds: ["w4", "w5"],
    action: "cut",
  });
  const view = TimelineViewSchema.parse(await json("/timeline"));
  await json("/commands", "POST", {
    composition: "index.html",
    expectedRevision: view.revision,
    commands: [
      { type: "setTrack", index: 0, name: "Talk", autoSelect: false },
      { type: "setMarker", id: "beat", frame: 30, name: "Beat" },
    ],
  });
  await json("/timeline-view?composition=index.html", "PUT", {
    heights: { "0": 120 },
    destinations: { video: 1 },
  });
  const place = { frame: 90, ppf: 4, scroll: 120, fitted: false };
  await json("/timeline-place?composition=index.html", "PUT", place);
  const original = await text("index.html");
  const before = await document();

  const copy = await duplicate({ composition: "index.html" });
  expect(copy.composition).toBe("Interview copy.html");

  const after = await document();
  expect(after.timelines[copy.composition]).toEqual(
    before.timelines["index.html"]!,
  );
  const copied = after.transcripts.find(
    (item) => item.sourceFile === copy.composition,
  )!;
  expect(copied.id).not.toBe(transcript.id);
  expect(copied).toMatchObject({
    mediaPath: transcript.mediaPath,
    words: transcript.words,
  });
  // The copy's captions are their own file, following the copy's transcript.
  const copyCaptions = CaptionsViewSchema.parse(
    ((await json("/captions")) as { captions: unknown[] }).captions.find(
      (item) => CaptionsViewSchema.parse(item).transcriptId === copied.id,
    ),
  );
  expect(copyCaptions.file).toBe("compositions/captions-2.html");
  expect(copyCaptions.stale).toBe(false);
  // Byte for byte, apart from the ids that must stay unique.
  expect(
    (await text(copy.composition))
      .replaceAll(copied.id, transcript.id)
      .replace("compositions/captions-2.html", captions.file),
  ).toBe(original);
  expect(await json(`/timeline-view?composition=${copy.composition}`)).toEqual(
    await json("/timeline-view?composition=index.html"),
  );
  // The copy is a timeline, so the empty template a Script cut leaves in it is not its scene.
  expect(
    TimelineViewSchema.parse(
      await json(`/timeline?composition=${copy.composition}`),
    ).timeline.clips.map(({ id }) => id),
  ).toEqual(
    TimelineViewSchema.parse(await json("/timeline")).timeline.clips.map(
      ({ id }) => id,
    ),
  );
  // It opens where the original was left.
  expect(await json("/timeline-open")).toMatchObject({
    places: { [copy.composition]: place },
  });

  // The copy's script and captions edit the copy alone.
  const duplicated = await text(copy.composition);
  const originalCaptions = await text(captions.file);
  await json(`/transcripts/${copied.id}/cuts`, "POST", {
    wordIds: ["w4", "w5"],
    action: "restore",
  });
  expect(await text(copy.composition)).not.toBe(duplicated);
  expect(await text("index.html")).toBe(original);
  expect(await text(captions.file)).toBe(originalCaptions);
  await json("/history/undo", "POST");

  const undo = await json("/history/undo", "POST");
  expect(undo).toMatchObject({
    entry: { label: "Undid: Duplicate Interview" },
  });
  expect(await exists(copy.composition)).toBe(false);
  expect(await exists("compositions/captions-2.html")).toBe(false);
  expect(await document()).toEqual(before);
  // Its view settings go with it.
  expect(
    Object.keys(JSON.parse(await text(".cutroom/view.json")).timelines),
  ).toEqual(["index.html"]);
  expect(await text("index.html")).toBe(original);

  await json("/history/redo", "POST");
  expect(await text(copy.composition)).toBe(duplicated);
  expect(await exists("compositions/captions-2.html")).toBe(true);
  expect(await document()).toEqual(after);
});

test("a duplicate keeps captions edited by hand as they are, under their own ids", async () => {
  const { id: transcriptId } = TranscriptSchema.parse(
    await json("/transcripts/import", "POST", {
      mediaPath: "talk.mp4",
      words,
    }),
  );
  const { file } = CaptionsViewSchema.parse(
    await json("/captions", "POST", { action: "generate", transcriptId }),
  );
  const edited = (await text(file))
    .replace("color:#fff", "color:#0ff")
    .replace("</style>", ".caption-word{letter-spacing:.02em}\n</style>");
  await writeFile(at(file), edited);
  await duplicate({ composition: "index.html" });
  const copied = (await document()).transcripts.find(
    ({ id }) => id !== transcriptId,
  )!;
  expect(
    (await text("compositions/captions-2.html"))
      .replaceAll("captions-2", "captions")
      .replaceAll(copied.id, transcriptId),
  ).toBe(edited);
  expect(await text(file)).toBe(edited);
});

test("a taken name gets the next number, and only a root-level timeline can be duplicated", async () => {
  expect(await duplicate({ name: "Cut" })).toMatchObject({
    composition: "Cut.html",
  });
  expect(await duplicate({ name: "Cut" })).toMatchObject({
    composition: "Cut 2.html",
  });
  expect(await duplicate({ composition: "Cut.html" })).toMatchObject({
    composition: "Cut copy.html",
  });
  expect(await duplicate({ name: "../Cut" })).toMatchObject({
    composition: "-Cut.html",
  });
  for (const file of ["Cut.html", "Cut 2.html", "Cut copy.html"])
    expect(await text(file)).toBe(source);
  expect(await json("/timelines")).toEqual({
    timelines: [
      "index.html",
      "-Cut.html",
      "Cut 2.html",
      "Cut copy.html",
      "Cut.html",
    ],
  });
  // Names keep to what a file system takes and the screen shows as written.
  for (const name of ["影".repeat(120), "Cut\u202Ebackwards"])
    expect(
      (
        await fixture.request(
          `/projects/${project.id}/timelines/duplicate`,
          "POST",
          { name },
        )
      ).status,
    ).toBe(400);
  const scene = await fixture.request(
    `/projects/${project.id}/timelines/duplicate`,
    "POST",
    { composition: "compositions/intro.html" },
  );
  expect(scene.status).toBe(400);
});

test("the project reopens on the last timeline where it was left, and on index.html once that file is gone", async () => {
  const { composition } = await duplicate({ name: "Cut" });
  expect(await json("/timeline-open")).toEqual({
    composition: "index.html",
    places: {},
  });
  await json("/timeline-open", "PUT", { composition });
  const place = { frame: 150, ppf: 6, scroll: 420, fitted: false };
  await json(`/timeline-place?composition=${composition}`, "PUT", place);
  // A fresh server reads what the last one saved in the project.
  await fixture.store.close();
  const reopened = await projectFixture();
  try {
    const moved = await reopened.store.importProject({ path: project.path });
    reopened.app.route(
      "/api/cutroom",
      createTimelineRoutes(reopened.store, reopened.review),
    );
    const open = async () =>
      (await reopened.request(`/projects/${moved.id}/timeline-open`)).json();
    expect(await open()).toEqual({
      composition: "Cut.html",
      places: { "Cut.html": place },
    });
    await rm(at("Cut.html"));
    expect(await open()).toMatchObject({ composition: "index.html" });
  } finally {
    await reopened.close();
  }
});

test("agents duplicate a timeline and edit the copy through MCP", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: createMcpHttpHandler({
      fetch: (url, init) => fixture.app.request(url, init),
    }),
  });
  const client = new Client({ name: "timeline-test", version: "1" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${server.port}/mcp`),
      ),
    );
    const result = (value: unknown) =>
      z
        .object({ structuredContent: z.object({ result: z.unknown() }) })
        .parse(value).structuredContent.result;
    const { composition } = DuplicateSchema.pick({ composition: true }).parse(
      result(
        await client.callTool({
          name: "timeline_duplicate",
          arguments: { projectId: project.id, name: "Agent cut" },
        }),
      ),
    );
    expect(composition).toBe("Agent cut.html");
    const read = TimelineViewSchema.parse(
      result(
        await client.callTool({
          name: "timeline_read",
          arguments: { projectId: project.id, composition },
        }),
      ),
    );
    await client.callTool({
      name: "timeline_edit",
      arguments: {
        projectId: project.id,
        composition,
        expectedRevision: read.revision,
        commands: [{ type: "remove", clipIds: ["talk"] }],
      },
    });
    expect(await text(composition)).not.toContain('id="talk"');
    expect(await text("index.html")).toBe(source);
    expect(
      result(
        await client.callTool({
          name: "project_read",
          arguments: { projectId: project.id },
        }),
      ),
    ).toMatchObject({ timelineFiles: ["index.html", "Agent cut.html"] });
  } finally {
    await client.close();
    await server.stop(true);
  }
});

test("a duplicate lints as a timeline of its own, not as a second entry or a scene", async () => {
  fixture.app.route(
    "/api",
    createHyperframesApi(fixture.store, fixture.review),
  );
  const starter = await fixture.store.create({ name: "Starter" });
  const lint = async () =>
    z
      .object({
        findings: z.array(z.object({ code: z.string(), file: z.string() })),
      })
      .parse(
        await (
          await fixture.app.request(`/api/projects/${starter.id}/lint`)
        ).json(),
      )
      .findings.map(({ code, file }) => `${file}: ${code}`)
      .sort();
  const before = await lint();
  const copy = await fixture.request(
    `/projects/${starter.id}/timelines/duplicate`,
    "POST",
    {},
  );
  expect(copy.status).toBe(201);
  expect(await lint()).toEqual(
    [
      ...before,
      ...before.map((line) => line.replace("index.html", "Starter copy.html")),
    ].sort(),
  );
});

test("Home dates the project by its latest timeline, not only index.html", async () => {
  const { composition } = await duplicate({ name: "Cut" });
  const old = new Date("2020-01-01");
  for (const file of ["index.html", "cutroom.json", composition])
    await utimes(at(file), old, old);
  const edited = new Date("2025-06-01");
  await utimes(at(composition), edited, edited);
  expect((await fixture.store.list())[0]?.updatedAt).toBe(edited.toISOString());
});

test("a timeline's Changes leave out edits made in another timeline", async () => {
  const { composition } = await duplicate({ name: "Cut" });
  const view = TimelineViewSchema.parse(await json("/timeline"));
  await json("/commands", "POST", {
    composition: "index.html",
    expectedRevision: view.revision,
    commands: [{ type: "remove", clipIds: ["talk"] }],
  });
  const edited = async (path: string) =>
    (await fixture.review.clipChanges(project, path)).clipEdits.map(
      (edit) => edit.composition,
    );
  expect(await edited("index.html")).toContain("index.html");
  expect(await edited(composition)).toEqual([]);
});

test("a long project name still gives its main timeline's duplicate a name that fits", async () => {
  const long = await fixture.store.create({ name: "影".repeat(120) });
  const response = await fixture.request(
    `/projects/${long.id}/timelines/duplicate`,
    "POST",
    {},
  );
  expect(response.status).toBe(201);
  const { composition } = DuplicateSchema.parse(await response.json());
  expect(Buffer.byteLength(composition)).toBeLessThanOrEqual(205);
});

test("an agent can replace a scene while preserving its timestamp and file size", async () => {
  const mount =
    '<div class="clip" data-composition-id="a" data-composition-src="intro.html" data-start="0" data-duration="2" data-track-index="1"></div>';
  await writeFile(
    at("index.html"),
    source.replace("</main>", mount + "</main>"),
  );
  const replace = async (body: string) => {
    const next = at("next.tmp");
    const stamp = new Date("2025-06-01");
    await writeFile(
      next,
      `<template><div data-composition-id="a" data-duration="2">${body.padEnd(100)}</div></template>`,
    );
    await utimes(next, stamp, stamp);
    await rename(next, at("intro.html"));
    return TimelineViewSchema.parse(await json("/timeline")).timeline
      .footageScenes;
  };

  expect(await replace("<p>Opening</p>")).toBeUndefined();
  expect(await replace('<video src="talk.mp4"></video>')).toEqual([
    "intro.html",
  ]);
});

test("a change to a scene two timelines play shows in both of them", async () => {
  await mkdir(at("compositions"));
  await writeFile(
    at("compositions/a.html"),
    `<template><div data-composition-id="a" data-duration="2"></div></template>`,
  );
  await writeFile(
    at("index.html"),
    source.replace(
      "</main>",
      `<div id="scene" class="clip" data-composition-id="a" data-composition-src="compositions/a.html" data-start="0" data-duration="2" data-track-index="1"></div></main>`,
    ),
  );
  const { composition } = await duplicate({ name: "Cut" });
  const affected = (path: string) =>
    affectedCompositions(
      project.path,
      path,
      compositionsAffectedBy(project.path, path),
    );
  expect(await affected("compositions/a.html")).toEqual(
    expect.arrayContaining(["index.html", composition]),
  );
  expect(await affected(composition)).toEqual([composition]);
});

test("undo names the timeline it changed, even when only its settings in cutroom.json changed", async () => {
  const { composition } = await duplicate({ name: "Cut" });
  const edit = async (path: string, command: unknown) => {
    const view = TimelineViewSchema.parse(
      await json(`/timeline?composition=${encodeURIComponent(path)}`),
    );
    await json("/commands", "POST", {
      composition: path,
      expectedRevision: view.revision,
      commands: [command],
    });
  };
  const step = async (direction: "undo" | "redo") =>
    z
      .object({ timelines: z.array(z.string()) })
      .parse(await json(`/history/${direction}`, "POST")).timelines;
  // Undoing or redoing the duplicate itself creates or removes the copy, which is not where it lands.
  expect(await step("undo")).toEqual([]);
  expect(await step("redo")).toEqual([]);
  await edit("index.html", { type: "setMarker", frame: 30, name: "Beat" });
  expect(await step("undo")).toEqual(["index.html"]);
  expect(await step("redo")).toEqual(["index.html"]);
  await edit(composition, { type: "remove", clipIds: ["talk"] });
  expect(await step("undo")).toEqual([composition]);
});

const commands = async (path: string, list: unknown[]) => {
  const view = TimelineViewSchema.parse(
    await json(`/timeline?composition=${encodeURIComponent(path)}`),
  );
  await json("/commands", "POST", {
    composition: path,
    expectedRevision: view.revision,
    commands: list,
  });
};
const historyEntries = async () =>
  z
    .object({
      entries: z.array(
        z.object({ id: z.string(), label: z.string(), undone: z.boolean() }),
      ),
    })
    .parse(await json("/history")).entries;

test("undoing a duplicate passes later edits in other timelines, and stops at edits to the copy", async () => {
  const { composition, historyId } = await duplicate({ name: "Cut" });
  await commands("index.html", [
    { type: "setMarker", frame: 30, name: "Beat" },
  ]);
  await commands("index.html", [{ type: "setTrack", index: 0, name: "Talk" }]);
  const undo = (entryId: string) =>
    fixture.request(`/projects/${project.id}/history/undo`, "POST", {
      entryId,
    });
  expect((await undo(historyId)).status).toBe(200);
  expect(await exists(composition)).toBe(false);
  // The edits in index.html stand.
  const settings = (await document()).timelines["index.html"]!;
  expect(settings.markers.map(({ name }) => name)).toEqual(["Beat"]);
  expect(settings.tracks.find(({ index }) => index === 0)?.name).toBe("Talk");

  const again = await duplicate({ name: "Cut" });
  await commands(again.composition, [{ type: "remove", clipIds: ["talk"] }]);
  const refused = await undo(again.historyId);
  expect(refused.status).toBe(409);
  expect(await refused.text()).toContain(
    "You made a related edit: Lifted clips",
  );
  expect(await exists(again.composition)).toBe(true);
});

test("a blocked undo of a duplicate names every later edit in its way", async () => {
  const copy = await duplicate({ name: "Cut" });
  await commands(copy.composition, [
    { type: "setMarker", frame: 30, name: "Beat" },
    { type: "setClip", clipId: "talk", opacity: 0.5 },
  ]);
  await commands("index.html", [
    { type: "setClip", clipId: "talk", opacity: 0.4 },
  ]);
  await commands("index.html", [
    {
      type: "insert",
      track: 1,
      at: 0,
      clip: { kind: "composition", src: copy.composition, duration: 30 },
    },
  ]);
  const entries = await historyEntries();
  const [edited, , placed] = entries.slice(-3).map(({ id }) => id);
  const refused = await fixture.request(
    `/projects/${project.id}/history/undo`,
    "POST",
    { entryId: copy.historyId },
  );
  expect(refused.status).toBe(409);
  const { conflict } = await refused.json();
  expect(conflict.newer).toEqual([edited, placed]);
  expect(conflict.undoTogether).toBeUndefined();
});

test("an agent undoes its own duplicate after the owner edited another timeline", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: createMcpHttpHandler({
      fetch: (url, init) => fixture.app.request(url, init),
    }),
  });
  const client = new Client({ name: "undo-test", version: "1" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${server.port}/mcp`),
      ),
    );
    const called = await client.callTool({
      name: "timeline_duplicate",
      arguments: { projectId: project.id, name: "Agent cut" },
    });
    expect(called.isError, JSON.stringify(called)).not.toBe(true);
    await commands("index.html", [
      { type: "setMarker", frame: 15, name: "Owner beat" },
    ]);
    const undone = await client.callTool({
      name: "history_undo",
      arguments: { projectId: project.id },
    });
    expect(undone.isError, JSON.stringify(undone)).not.toBe(true);
    expect(await exists("Agent cut.html")).toBe(false);
    expect(
      (await document()).timelines["index.html"]!.markers.map(
        ({ name }) => name,
      ),
    ).toEqual(["Owner beat"]);
    expect((await historyEntries()).at(-1)?.label).toBe(
      "Undid: Duplicate Interview",
    );
  } finally {
    await client.close();
    await server.stop(true);
  }
});

test("lint checks the open timeline's media and scenes in full, and every timeline when none is open", async () => {
  fixture.app.route(
    "/api",
    createHyperframesApi(fixture.store, fixture.review),
  );
  const { composition } = await duplicate({ name: "Cut" });
  // Only the copy plays footage that is not there.
  await writeFile(
    at(composition),
    source.replace('src="talk.mp4"', 'src="gone.mp4"'),
  );
  const lint = async (open?: string) =>
    z
      .object({
        findings: z.array(z.object({ code: z.string(), file: z.string() })),
      })
      .parse(
        await (
          await fixture.app.request(
            `/api/projects/${project.id}/lint${open ? `?composition=${encodeURIComponent(open)}` : ""}`,
          )
        ).json(),
      )
      .findings.filter(({ file }) => file === composition)
      .map(({ code }) => code);
  const missing = (codes: string[]) => codes.includes("missing_local_asset");
  // project_lint names no timeline: the broken copy is reported.
  expect(missing(await lint())).toBe(true);
  expect(missing(await lint(composition))).toBe(true);
  // While index.html is open the copy gets its own file's lint, and it follows the copy's bytes.
  expect(missing(await lint("index.html"))).toBe(false);
  const own = await lint("index.html");
  expect(own).toContain("video_missing_muted");
  await writeFile(at(composition), source.replace("<video ", "<video muted "));
  expect(await lint("index.html")).not.toContain("video_missing_muted");
});

test("a scene's font is declared by the timelines that play it, not by another timeline", async () => {
  fixture.app.route(
    "/api",
    createHyperframesApi(fixture.store, fixture.review),
  );
  const timeline = (families: string[], scenes: string[]) =>
    source
      .replace(
        "<head></head>",
        `<head><style>${families.map((family) => `@font-face{font-family:"${family}";src:url("font.woff2")}`).join("")}</style></head>`,
      )
      .replace(
        "</main>",
        `${scenes.map((scene) => `<div id="${scene}" class="clip" data-composition-id="${scene}" data-composition-src="compositions/${scene}.html" data-start="0" data-duration="2" data-track-index="1"></div>`).join("")}</main>`,
      );
  await writeFile(
    at("index.html"),
    timeline(["Brand Sans"], ["intro", "shared"]),
  );
  await writeFile(
    at("Cut.html"),
    timeline(["Brand Sans", "Cut Display"], ["cut", "shared"]),
  );
  await mkdir(at("compositions"));
  for (const [scene, family] of [
    ["intro", "Brand Sans"],
    ["cut", "Brand Sans"],
    // Only Cut.html declares it, and index.html plays this scene too.
    ["shared", "Cut Display"],
    // Played by no timeline.
    ["loose", "Brand Sans"],
  ])
    await writeFile(
      at(`compositions/${scene}.html`),
      `<template><div data-composition-id="${scene}" data-duration="2"><style>p{font-family:"${family}",sans-serif}</style><p>Words</p></div></template>`,
    );
  const missingFonts = async (open?: string) =>
    z
      .object({
        findings: z.array(z.object({ code: z.string(), file: z.string() })),
      })
      .parse(
        await (
          await fixture.app.request(
            `/api/projects/${project.id}/lint${open ? `?composition=${encodeURIComponent(open)}` : ""}`,
          )
        ).json(),
      )
      .findings.filter(({ code }) => code === "font_family_without_font_face")
      .map(({ file }) => file)
      .sort();
  for (const open of [undefined, "index.html", "Cut.html"])
    expect(await missingFonts(open)).toEqual([
      "compositions/loose.html",
      "compositions/shared.html",
    ]);
});

test("a font picked for a duplicate's split captions reaches every file they play", async () => {
  await writeFile(
    at("index.html"),
    source.replace(
      "<head></head>",
      `<head><style>@font-face{font-family:"Brand Sans";src:url("brand.woff2")}</style></head>`,
    ),
  );
  const transcript = TranscriptSchema.parse(
    await json("/transcripts/import", "POST", { mediaPath: "talk.mp4", words }),
  );
  const { clipId } = CaptionsViewSchema.parse(
    await json("/captions", "POST", {
      action: "generate",
      transcriptId: transcript.id,
    }),
  );
  const { revision } = TimelineViewSchema.parse(await json("/timeline"));
  await json("/commands", "POST", {
    expectedRevision: revision,
    commands: [{ type: "split", at: 180, clipIds: [clipId] }],
  });
  const copy = await duplicate({ composition: "index.html" });
  const copied = (await document()).transcripts.find(
    (item) => item.sourceFile === copy.composition,
  )!;
  const view = CaptionsViewSchema.parse(
    await json("/captions", "POST", {
      action: "font",
      transcriptId: copied.id,
      font: "Brand Sans",
    }),
  );
  expect(view.fonts).toEqual(["Brand Sans"]);
  const files = [
    ...(await text(copy.composition)).matchAll(
      /data-composition-src="([^"]+)"/g,
    ),
  ].map(([, file]) => file!);
  expect(new Set(files).size).toBe(2);
  for (const file of files)
    expect(await text(file)).toContain('data-caption-font="Brand Sans"');
});

test("restyling, correcting or transforming a duplicate's split captions reaches every file they play", async () => {
  const transcript = TranscriptSchema.parse(
    await json("/transcripts/import", "POST", { mediaPath: "talk.mp4", words }),
  );
  const { clipId } = CaptionsViewSchema.parse(
    await json("/captions", "POST", {
      action: "generate",
      transcriptId: transcript.id,
    }),
  );
  const { revision } = TimelineViewSchema.parse(await json("/timeline"));
  await json("/commands", "POST", {
    expectedRevision: revision,
    commands: [{ type: "split", at: 180, clipIds: [clipId] }],
  });
  const copy = await duplicate({ composition: "index.html" });
  const transcriptId = (await document()).transcripts.find(
    (item) => item.sourceFile === copy.composition,
  )!.id;
  for (const edit of [
    { action: "style", style: "plain" },
    { action: "word", wordId: "w6", text: "Keeps" },
    { action: "transform", wordIds: ["w7"], transform: { y: -18 } },
  ])
    await json("/captions", "POST", { ...edit, transcriptId });
  const files = [
    ...(await text(copy.composition)).matchAll(
      /data-composition-src="([^"]+)"/g,
    ),
  ].map(([, file]) => file!);
  expect(new Set(files).size).toBe(2);
  for (const file of files) {
    const html = await text(file);
    expect(html).toContain('data-caption-style="plain"');
    expect(html).toContain(">Keeps</span>");
    expect(html).toContain("translate:0px -18px");
  }
});

test("a scene written before the scene it plays finds it once that file is there", async () => {
  await mkdir(at("scenes"));
  await writeFile(
    at("scenes/intro.html"),
    '<template><div data-composition-src="scenes/inner.html"></div></template>',
  );
  const played = async () => [
    ...(await playedCompositions(project.path, "scenes/intro.html")),
  ];
  await played();
  await writeFile(at("scenes/inner.html"), "<template></template>");
  expect(await played()).toEqual(["scenes/intro.html", "scenes/inner.html"]);
});
