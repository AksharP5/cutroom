import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AGENT_HEADER, REVIEW_LEDGER_PATH } from "../src/shared/review";
import {
  EDIT_HISTORY_HEADER,
  EDIT_SUMMARY_HEADER,
  TimelineViewSchema,
} from "../src/shared/timeline/schema";
import { ReviewChangesSchema } from "../src/shared/timeline/reviewChanges";
import { createReviewService } from "../src/server/projects/review";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { projectFixture } from "./project-fixture";
import { addStarterClips } from "./starter-clips";

test("agent clip marks survive reload, clear on Accept or return to accepted source, and include source changes", async () => {
  const fixture = await projectFixture();
  const { store, review, app, request } = fixture;
  app.route("/api/cutroom", createTimelineRoutes(store, review));
  const project = await store.create({ name: "Agent marks" });
  await addStarterClips(project);
  const path = `/projects/${project.id}`;
  const actor = review.agent(project, undefined);
  const read = async () =>
    TimelineViewSchema.parse(await (await request(`${path}/timeline`)).json());
  const edit = async (id: string, label: string, agent = true) => {
    const view = await read();
    const response = await app.request(`/api/cutroom${path}/commands`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(agent && { [AGENT_HEADER]: "external" }),
      },
      body: JSON.stringify({
        expectedRevision: view.revision,
        commands: [{ type: "setClip", clipId: id, label }],
      }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    return TimelineViewSchema.parse(await response.json());
  };
  try {
    const note = await review.add(
      project,
      { body: "Rename", time: 0, compositionPath: "index.html" },
      undefined,
    );
    await review.act(project, note.id, { type: "claim" }, actor);
    expect((await edit("headline", "Opening")).agentChanges).toEqual([
      "headline",
    ]);
    expect(
      (await createReviewService(store).clipChanges(project, "index.html"))
        .agentChanges,
    ).toEqual(["headline"]);
    await review.act(
      project,
      note.id,
      { type: "complete", note: "Renamed" },
      actor,
    );
    await review.act(project, note.id, { type: "accept" }, { kind: "human" });
    expect((await read()).agentChanges).toEqual([]);
    await edit("caption", "Agent caption");
    expect(
      (await edit("caption", "Getting started", false)).agentChanges,
    ).toEqual([]);
    const source = await (await request(`${path}/source`)).json();
    const saved = await app.request(`/api/cutroom${path}/source`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        [AGENT_HEADER]: "external",
      },
      body: JSON.stringify({
        path: "./index.html",
        expectedVersion: source.version,
        content: source.content.replace(
          'class="clip title"',
          'class="clip title" style="opacity:.8"',
        ),
      }),
    });
    expect(saved.status).toBe(200);
    expect((await read()).agentChanges).toEqual(["headline"]);
    expect(
      (await createReviewService(store).clipChanges(project, "./index.html"))
        .agentChanges,
    ).toEqual(["headline"]);
    const refused = await app.request(
      `/api/cutroom${path}/review/changes/accept`,
      { method: "POST", headers: { [AGENT_HEADER]: "external" } },
    );
    expect(refused.status).toBe(409);
    expect(
      (await request(`${path}/review/changes/accept`, "POST")).status,
    ).toBe(200);
    expect((await read()).agentChanges).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("unreadable review metadata does not block timeline reads or source repairs", async () => {
  const fixture = await projectFixture();
  const { store, review, app, request } = fixture;
  app.route("/api/cutroom", createTimelineRoutes(store, review));
  const project = await store.create({ name: "Repair source" });
  await addStarterClips(project);
  const path = `/projects/${project.id}`;
  try {
    await mkdir(`${project.path}/.cutroom`, { recursive: true });
    await writeFile(`${project.path}/.cutroom/review.json`, "broken");
    expect((await request(`${path}/timeline`)).status).toBe(200);
    const source = await (await request(`${path}/source`)).json();
    const response = await request(`${path}/source`, "PUT", {
      path: "index.html",
      expectedVersion: source.version,
      content: source.content.replace(
        "Drop media in, or ask your agent to start.",
        "Repaired",
      ),
    });
    expect(response.status).toBe(200);
  } finally {
    await fixture.close();
  }
});

test("two claimed notes own their individual edits, and accepting either clears only its clips", async () => {
  const fixture = await projectFixture();
  const { store, review, app, request } = fixture;
  app.route("/api/cutroom", createTimelineRoutes(store, review));
  const project = await store.create({ name: "Two claimed notes" });
  await addStarterClips(project);
  const actor = review.agent(project, undefined);
  const base = `/projects/${project.id}`;
  const notes = await Promise.all(
    ["Headline", "Caption"].map((body) =>
      review.add(
        project,
        { body, time: 0, compositionPath: "index.html" },
        undefined,
      ),
    ),
  );
  for (const note of notes)
    await review.act(project, note.id, { type: "claim" }, actor);
  const edit = async (clipId: string, noteId?: string) => {
    const { revision } = TimelineViewSchema.parse(
      await (await request(`${base}/timeline`)).json(),
    );
    return app.request(`/api/cutroom${base}/commands`, {
      method: "POST",
      headers: {
        [AGENT_HEADER]: "external",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        expectedRevision: revision,
        noteId,
        commands: [{ type: "setClip", clipId, label: `Edited ${clipId}` }],
      }),
    });
  };
  try {
    expect((await edit("headline")).status).toBe(409);
    expect((await edit("headline", "not-claimed")).status).toBe(409);
    expect(
      (await review.clipChanges(project, "index.html")).agentChanges,
    ).toEqual([]);
    const headline = await edit("headline", notes[0]!.id);
    expect(headline.status).toBe(200);
    const headlineRevision = headline.headers.get(EDIT_HISTORY_HEADER);
    expect(headlineRevision).toBeTruthy();
    // Source edits use the same note attribution as timeline commands.
    const source = await (await request(`${base}/source`)).json();
    const saved = await app.request(`/api/cutroom${base}/source`, {
      method: "PUT",
      headers: {
        [AGENT_HEADER]: "external",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        path: "index.html",
        noteId: notes[1]!.id,
        expectedVersion: source.version,
        content: source.content.replace(
          'class="clip caption"',
          'class="clip caption" style="opacity:.8"',
        ),
      }),
    });
    expect(saved.status).toBe(200);
    expect(
      (await review.clipChanges(project, "index.html")).agentChanges.sort(),
    ).toEqual(["caption", "headline"]);
    const completed = await Promise.all(
      notes.map((note) =>
        review.act(
          project,
          note.id,
          { type: "complete", note: "Changed its clip" },
          actor,
        ),
      ),
    );
    expect(completed[0]?.review).toMatchObject({
      status: "done",
      revision: headlineRevision,
    });
    await review.act(
      project,
      notes[0]!.id,
      { type: "accept" },
      { kind: "human" },
    );
    expect(
      (await review.clipChanges(project, "index.html")).agentChanges,
    ).toEqual(["caption"]);
    expect(
      (await createReviewService(store).clipChanges(project, "index.html"))
        .agentChanges,
    ).toEqual(["caption"]);
    await review.act(
      project,
      notes[1]!.id,
      { type: "accept" },
      { kind: "human" },
    );
    expect(
      (await review.clipChanges(project, "index.html")).agentChanges,
    ).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("an unlabelled agent edit is named from its commands, and unaccepted agent work outlives the ledger cap", async () => {
  const fixture = await projectFixture();
  const { store, review, app, request } = fixture;
  app.route("/api/cutroom", createTimelineRoutes(store, review));
  const project = await store.create({ name: "Ledger cap" });
  await addStarterClips(project);
  const path = `/projects/${project.id}`;
  // One agent-edited clip and 210 others, so a single owner batch writes more rows than the cap.
  const clips = Array.from(
    { length: 210 },
    (_, index) =>
      `<div id="c${index}" class="clip" data-start="0" data-duration="1" data-track-index="${index + 1}"></div>`,
  ).join("");
  await writeFile(
    `${project.path}/index.html`,
    `<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="1"><div id="title" class="clip" data-start="0" data-duration="1" data-track-index="0"></div>${clips}</main></body></html>`,
  );
  const read = async () =>
    TimelineViewSchema.parse(
      await (await request(`${path}/timeline?clipEdits=1`)).json(),
    );
  const send = async (commands: unknown[], agent: boolean) => {
    const response = await app.request(`/api/cutroom${path}/commands`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(agent && { [AGENT_HEADER]: "external" }),
      },
      body: JSON.stringify({
        expectedRevision: (await read()).revision,
        ...(!agent && { label: "Renamed every clip" }),
        commands,
      }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    return decodeURIComponent(response.headers.get(EDIT_SUMMARY_HEADER)!);
  };
  try {
    await send([{ type: "setClip", clipId: "title", opacity: 0.5 }], true);
    const named = (await read()).clipEdits?.find(
      (edit) => edit.clipId === "title",
    );
    expect(named?.label).toBe("Set opacity to 50%");
    // The film grows with its last clip. That row sits in Review away from the clip, so it
    // says what happened to which clip instead of "Edited index.html composition".
    const grown = await send(
      [{ type: "trim", clipId: "title", edge: "end", to: 60 }],
      true,
    );
    expect(grown).toBe("Extended a text clip by 1 s");
    expect(
      (await read()).clipEdits
        ?.filter((edit) => edit.clipId === null)
        .map((edit) => edit.label),
    ).toEqual(["Extended a text clip by 1 s"]);
    await send(
      Array.from({ length: 210 }, (_, index) => ({
        type: "setClip",
        clipId: `c${index}`,
        label: `Clip ${index}`,
      })),
      false,
    );
    const view = await read();
    expect(view.agentChanges).toEqual(["title"]);
    expect(
      view.clipEdits?.some(
        (edit) => edit.clipId === "title" && edit.by === "agent",
      ),
    ).toBe(true);
    // The overview keeps the owner's entire batch together without sending
    // either of the agent's changes. Selecting the title still shows both.
    const overview = await request(`${path}/timeline/changes`, "POST", {
      view: "overview",
    });
    expect(await overview.json()).toEqual({
      rows: [expect.objectContaining({ by: "human" })],
    });
    const selected = await request(`${path}/timeline/changes`, "POST", {
      view: "inspector",
      clipIds: ["title"],
    });
    expect(await selected.json()).toEqual({
      rows: [
        expect.objectContaining({ by: "agent", label: "Set opacity to 50%" }),
        expect.objectContaining({
          by: "agent",
          label: "Trimmed end to 00:00:02:00",
        }),
      ],
    });
  } finally {
    await fixture.close();
  }
});

test("shared script edits make one composition row that accepts, undoes, and redoes without clip marks", async () => {
  const fixture = await projectFixture();
  const { store, review, app, request } = fixture;
  app.route("/api/cutroom", createTimelineRoutes(store, review));
  const project = await store.create({ name: "Shared script review" });
  await addStarterClips(project);
  const path = `/projects/${project.id}`;
  const read = () => review.clipChanges(project, "index.html");
  const save = async (content: string) => {
    const source = await (await request(`${path}/source`)).json();
    const response = await app.request(`/api/cutroom${path}/source`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        [AGENT_HEADER]: "external",
      },
      body: JSON.stringify({
        path: "index.html",
        expectedVersion: source.version,
        content,
      }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
  };
  try {
    const source = await (await request(`${path}/source`)).json();
    await save(
      source.content.replace(
        "</body>",
        "<script>window.setting = 1;</script></body>",
      ),
    );
    const view = await read();
    expect(view.agentChanges).toEqual([]);
    const rows = view.clipEdits.filter((edit) => edit.by === "agent");
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row).toMatchObject({
      clipId: null,
      label: "Edited index.html composition",
      accepted: false,
      resolution: undefined,
    });
    // A no-op save must not append a duplicate against the same history entry.
    await save((await (await request(`${path}/source`)).json()).content);
    expect(
      (await read()).clipEdits.filter((edit) => edit.by === "agent"),
    ).toEqual(rows);
    const undo = await request(`${path}/history/undo`, "POST", {
      entryId: row.historyId,
    });
    expect(undo.status, await undo.clone().text()).toBe(200);
    expect((await read()).clipEdits.some((edit) => edit.id === row.id)).toBe(
      false,
    );
    const { entry } = await undo.json();
    expect(
      (await request(`${path}/history/redo`, "POST", { entryId: entry.id }))
        .status,
    ).toBe(200);
    expect((await read()).clipEdits.find((edit) => edit.id === row.id)).toEqual(
      row,
    );
    await review.acceptChanges(project, row.id);
    expect(
      (await read()).clipEdits.find((edit) => edit.id === row.id)?.accepted,
    ).toBe(true);
    expect((await read()).agentChanges).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("pending cuts follow later edits, while a split keeps both surviving changed pieces", async () => {
  const fixture = await projectFixture();
  const { app, store, review, request } = fixture;
  app.route("/api/cutroom", createTimelineRoutes(store, review));
  const project = await store.create({ name: "Review a shorter cut" });
  const root = `/projects/${project.id}`;
  await writeFile(
    join(project.path, "index.html"),
    `<main data-composition-id="main" data-fps="30" data-duration="6"><div id="card" class="clip" data-start="0" data-duration="6" data-track-index="0">Card</div></main>`,
  );
  const read = async () =>
    TimelineViewSchema.parse(
      await (await request(root + "/timeline?clipEdits=1")).json(),
    );
  const edit = async (command: unknown, agent = false) => {
    const response = await app.request(`/api/cutroom${root}/commands`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(agent && { [AGENT_HEADER]: "external" }),
      },
      body: JSON.stringify({
        expectedRevision: (await read()).revision,
        commands: [command],
      }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    return TimelineViewSchema.parse(await response.json());
  };
  try {
    const cut = (from: number, to: number, agent = false) =>
      edit({ type: "removeRange", from, to, ripple: true }, agent);
    await edit({ type: "setClip", clipId: "card", label: "New title" }, true);
    const initial = await cut(120, 135, true);
    expect(initial.agentMarks).toMatchObject([{ frame: 120, length: 15 }]);
    const shortened = await cut(0, 60);
    expect(shortened.agentMarks).toMatchObject([{ frame: 60, length: 15 }]);
    expect(
      (await createReviewService(store).changeSummary(project, "index.html"))
        .agentMarks,
    ).toEqual(shortened.agentMarks!);
    const split = await edit({
      type: "removeRange",
      from: 15,
      to: 30,
      ripple: false,
    });
    expect(split.timeline.clips.length).toBeGreaterThan(
      shortened.timeline.clips.length,
    );
    for (const { id } of split.timeline.clips)
      expect(split.agentChanges).toContain(id);
    expect(split.agentMarks).toEqual(shortened.agentMarks);
    const inserted = await edit({
      type: "insert",
      mode: "insert",
      at: 0,
      track: 0,
      clip: { kind: "title", id: "intro", text: "Start", duration: 30 },
    });
    expect(inserted.agentMarks).toMatchObject([{ frame: 90, length: 15 }]);
    expect(inserted.agentChanges).not.toContain("intro");
    expect((await cut(85, 95)).agentMarks).toEqual([]);
    const undo = await request(root + "/history/undo", "POST", {});
    expect(undo.status, await undo.clone().text()).toBe(200);
    expect((await read()).agentMarks).toEqual(inserted.agentMarks);
    expect(
      (
        await request(root + "/history/redo", "POST", {
          entryId: (await undo.json()).entry.id,
        })
      ).status,
    ).toBe(200);
    expect((await read()).agentMarks).toEqual([]);
    await review.acceptChanges(project);
    expect((await read()).agentChanges).toEqual([]);
    await edit(
      {
        type: "insert",
        mode: "insert",
        at: 0,
        track: 0,
        clip: { kind: "title", id: "credit", text: "Credit", duration: 90 },
      },
      true,
    );
    const pieces = await edit({
      type: "removeRange",
      from: 30,
      to: 60,
      ripple: false,
    });
    const right = pieces.timeline.clips.find((clip) => clip.start === 60)!;
    const tail = await edit({
      type: "remove",
      clipIds: ["credit"],
      ripple: false,
    });
    expect(tail.agentChanges).toContain(right.id);
  } finally {
    await fixture.close();
  }
});

test("agent ripple deletes exclude shifted downstream clips, record the cut frame, and still accept or undo as a whole", async () => {
  const fixture = await projectFixture();
  const { app, store, review } = fixture;
  app.route("/api/cutroom", createTimelineRoutes(store, review));
  const project = await store.create({ name: "Ripple agent changes" });
  const clips = ["a", "b", "c", "d", "e", "f"].map(
    (id, index) =>
      `<div id="${id}" class="clip" data-start="${index * 5}" data-duration="5" data-track-index="0">${id}</div>`,
  );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body><main data-composition-id="main" data-fps="30" data-duration="30">${clips.join("")}</main></body></html>`,
  );
  const path = `/projects/${project.id}`;
  const read = async () =>
    TimelineViewSchema.parse(
      await (
        await app.request(`/api/cutroom${path}/timeline?clipEdits=1`)
      ).json(),
    );
  const agentCommand = async (label: string, commands: unknown[]) => {
    const current = await read();
    const response = await app.request(`/api/cutroom${path}/commands`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [AGENT_HEADER]: "external",
      },
      body: JSON.stringify({
        expectedRevision: current.revision,
        label,
        commands,
      }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    return TimelineViewSchema.parse(await response.json());
  };
  try {
    // Ripple delete b and c (at 5s = frame 150); d, e, f only shift earlier.
    const afterRipple = await agentCommand("Ripple delete b and c", [
      { type: "remove", clipIds: ["b", "c"], ripple: true },
    ]);
    expect(afterRipple.timeline.clips.map(({ id }) => id)).toEqual([
      "a",
      "d",
      "e",
      "f",
    ]);
    // Shifted downstream clips d, e, f must not appear in agentChanges.
    expect(afterRipple.agentChanges).not.toContain("d");
    expect(afterRipple.agentChanges).not.toContain("e");
    expect(afterRipple.agentChanges).not.toContain("f");
    expect(afterRipple.agentMarks).toEqual([
      { frame: 150, label: "Ripple delete b and c" },
    ]);
    // A ledger from before cut marks kept bare frames, and still reads as the same mark.
    const ledgerPath = join(project.path, REVIEW_LEDGER_PATH);
    const saved = await readFile(ledgerPath, "utf8");
    expect(saved).toContain('"marks":[{"frame":150}]');
    await writeFile(
      ledgerPath,
      saved.replace('"marks":[{"frame":150}]', '"frames":[150]'),
    );
    expect((await read()).agentMarks).toEqual(afterRipple.agentMarks);

    // Undo restores both the deleted clips and the shifted clips' positions.
    const full = await read();
    const row = full.clipEdits?.find((edit) => edit.by === "agent");
    expect(row?.historyId).toBeTruthy();
    const undo = await app.request(`/api/cutroom${path}/history/undo`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entryId: row!.historyId }),
    });
    expect(undo.status, await undo.clone().text()).toBe(200);
    const restored = await read();
    expect(restored.timeline.clips.map(({ id, start }) => [id, start])).toEqual(
      [
        ["a", 0],
        ["b", 150],
        ["c", 300],
        ["d", 450],
        ["e", 600],
        ["f", 750],
      ],
    );
    expect(restored.agentMarks?.map(({ frame }) => frame)).toEqual([]);

    // Redo and Accept clears the agent change and cut tick.
    const redo = await app.request(`/api/cutroom${path}/history/redo`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entryId: (await undo.json()).entry.id }),
    });
    expect(redo.status, await redo.clone().text()).toBe(200);
    const afterRedo = await read();
    expect(afterRedo.agentMarks?.map(({ frame }) => frame)).toEqual([150]);
    const redoRow = afterRedo.clipEdits?.find((edit) => edit.by === "agent");
    await review.acceptChanges(project, undefined, undefined, {
      composition: "index.html",
      groupId: redoRow!.historyId!,
    });
    const afterAccept = await read();
    expect(afterAccept.agentChanges).toEqual([]);
    expect(afterAccept.agentMarks?.map(({ frame }) => frame)).toEqual([]);

    // A deliberate non-ripple move still marks the moved clip as changed, including an overwrite move that trims the clip it lands on.
    const afterMove = await agentCommand("Move f earlier over e", [
      { type: "move", clipIds: ["f"], by: -75 },
    ]);
    expect(afterMove.agentChanges).toContain("f");
    expect(afterMove.agentChanges).toContain("e");
  } finally {
    await fixture.close();
  }
});

test("an agent ripple under a music bed marks the cut, not the bed's whole length", async () => {
  const fixture = await projectFixture();
  const { app, store } = fixture;
  app.route("/api/cutroom", createTimelineRoutes(store, fixture.review));
  const project = await store.create({ name: "Ripple under a bed" });
  const shots = ["a", "b", "c", "d"].map(
    (id, index) =>
      `<div id="${id}" class="clip" data-start="${index * 5}" data-duration="5" data-track-index="0">${id}</div>`,
  );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body><main data-composition-id="main" data-fps="30" data-duration="20">${shots.join("")}` +
      `<audio id="bed" src="bed.wav" data-start="0" data-duration="20" data-track-index="1"></audio></main></body></html>`,
  );
  const path = `/api/cutroom/projects/${project.id}`;
  try {
    const before = TimelineViewSchema.parse(
      await (await app.request(`${path}/timeline`)).json(),
    );
    const response = await app.request(`${path}/commands`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [AGENT_HEADER]: "external",
      },
      body: JSON.stringify({
        expectedRevision: before.revision,
        commands: [{ type: "remove", clipIds: ["b"], ripple: true }],
      }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const after = TimelineViewSchema.parse(
      await (await app.request(`${path}/timeline?clipEdits=1`)).json(),
    );
    const beds = after.timeline.clips.filter(({ track }) => track === 1);
    expect(beds.map(({ start, duration }) => [start, duration])).toEqual([
      [0, 150],
      [150, 300],
    ]);
    // The bed's two pieces would make the span cover the whole timeline; the tick at the cut
    // marks them instead. They stay in the edit for review. b is gone, so it draws nothing.
    expect(after.agentChanges).toEqual(["b"]);
    expect(after.agentMarks?.map(({ frame }) => frame)).toEqual([150]);
    expect(
      after.clipEdits
        ?.filter((edit) => edit.by === "agent")
        .flatMap(({ clipId }) => clipId ?? [])
        .toSorted(),
    ).toEqual(["b", ...beds.map(({ id }) => id)].toSorted());
    const adjust = async (command: unknown) => {
      const view = await (await app.request(`${path}/timeline`)).json();
      const response = await app.request(`${path}/commands`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedRevision: view.revision,
          commands: [command],
        }),
      });
      expect(response.status, await response.clone().text()).toBe(200);
      return TimelineViewSchema.parse(await response.json());
    };
    const nudged = await adjust({
      type: "move",
      clipIds: beds.map(({ id }) => id),
      by: 3,
    });
    expect(nudged.agentMarks).toEqual(after.agentMarks);
    await adjust({
      type: "insert",
      mode: "overwrite",
      at: 120,
      track: 2,
      clip: { kind: "title", id: "title", text: "Opening", duration: 60 },
    });
    const moved = await adjust({ type: "move", clipIds: ["title"], by: 15 });
    expect(moved.agentMarks).toEqual(after.agentMarks);
  } finally {
    await fixture.close();
  }
});

test("each clip an agent ripple-deletes in one edit is marked where its own cut closed", async () => {
  const fixture = await projectFixture();
  const { app, store } = fixture;
  app.route("/api/cutroom", createTimelineRoutes(store, fixture.review));
  const project = await store.create({ name: "Two ripple deletes" });
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body><main data-composition-id="main" data-fps="30" data-duration="8">
      <div id="pause-a" class="clip" data-start="1" data-duration="1" data-track-index="0">One</div>
      <div id="pause-b" class="clip" data-start="4" data-duration="1" data-track-index="0">Two</div>
      <audio id="voice" src="voice.wav" data-start="0" data-duration="8" data-track-index="1"></audio>
    </main></body></html>`,
  );
  const path = `/api/cutroom/projects/${project.id}`;
  try {
    const before = TimelineViewSchema.parse(
      await (await app.request(`${path}/timeline`)).json(),
    );
    const response = await app.request(`${path}/commands`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [AGENT_HEADER]: "external",
      },
      body: JSON.stringify({
        expectedRevision: before.revision,
        commands: [
          { type: "remove", clipIds: ["pause-a", "pause-b"], ripple: true },
        ],
      }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const after = TimelineViewSchema.parse(
      await (await app.request(`${path}/timeline`)).json(),
    );
    expect(
      after.timeline.clips.map(({ start, duration }) => [start, duration]),
    ).toEqual([
      [0, 30],
      [30, 60],
      [90, 90],
    ]);
    // The second pause was at 120, and closing the first moved it to 90.
    expect(after.agentMarks?.map(({ frame }) => frame)).toEqual([30, 90]);
  } finally {
    await fixture.close();
  }
});

test("clips an agent adds after its ripple keep their marks on the tracks it cut", async () => {
  const fixture = await projectFixture();
  const { app, store } = fixture;
  app.route("/api/cutroom", createTimelineRoutes(store, fixture.review));
  const project = await store.create({ name: "Add after a ripple" });
  const media = Bun.spawnSync(
    [
      "ffmpeg",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=64x36:r=30:d=2",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=2",
      "-shortest",
      join(project.path, "broll.mp4"),
    ],
    { stderr: "pipe" },
  );
  expect(media.exitCode).toBe(0);
  const shots = ["a", "b", "c", "d"].map(
    (id, index) =>
      `<div id="${id}" class="clip" data-start="${index * 5}" data-duration="5" data-track-index="0">${id}</div>`,
  );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body><main data-composition-id="main" data-fps="30" data-duration="20">${shots.join("")}` +
      `<div id="t0" class="clip" data-start="0" data-duration="19" data-track-index="1">Chapter</div>` +
      `<div id="label" class="clip" data-start="19" data-duration="1" data-track-index="1">Label</div>` +
      `<audio id="bed" src="bed.wav" data-start="0" data-duration="20" data-track-index="2"></audio></main></body></html>`,
  );
  const path = `/api/cutroom/projects/${project.id}`;
  const headers = {
    "content-type": "application/json",
    [AGENT_HEADER]: "external",
  };
  try {
    const before = TimelineViewSchema.parse(
      await (await app.request(`${path}/timeline`)).json(),
    );
    const copy = await app.request(`${path}/timeline/copy`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        clipIds: ["label"],
        expectedRevision: before.revision,
      }),
    });
    expect(copy.status, await copy.clone().text()).toBe(200);
    const { id: clipboardId } = await copy.json();
    const response = await app.request(`${path}/commands`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        expectedRevision: before.revision,
        commands: [
          { type: "remove", clipIds: ["b"], ripple: true },
          // After the ripple V2 and A1 end at 15 s: everything below lands after them.
          {
            type: "insert",
            track: 1,
            at: 450,
            clip: { id: "newtitle", kind: "title", text: "End", duration: 30 },
          },
          { type: "paste", clipboardId, at: 480 },
          {
            type: "insert",
            track: 0,
            at: 450,
            clip: {
              id: "broll",
              kind: "video",
              src: "broll.mp4",
              duration: 60,
            },
            linkedAudio: { id: "broll-sound", track: 2 },
          },
        ],
      }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const after = TimelineViewSchema.parse(
      await (await app.request(`${path}/timeline`)).json(),
    );
    const pasted = after.timeline.clips.find(
      ({ track, start }) => track === 1 && start === 480,
    );
    expect(pasted?.id).toBeDefined();
    expect(
      after.timeline.clips.find(({ id }) => id === "broll-sound")?.track,
    ).toBe(2);
    // The title and bed the ripple cut are marked by the cut; what the agent added is marked whole.
    expect(after.agentChanges?.toSorted()).toEqual(
      ["b", "broll", "broll-sound", "newtitle", pasted!.id].toSorted(),
    );
    expect(after.agentMarks?.map(({ frame }) => frame)).toContain(150);
  } finally {
    await fixture.close();
  }
});

test("closeGap records the gap start frame rather than an arbitrary frame inside the gap", async () => {
  const fixture = await projectFixture();
  const { app, store } = fixture;
  app.route("/api/cutroom", createTimelineRoutes(store, fixture.review));
  const project = await store.create({ name: "Close gap tick" });
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body><main data-composition-id="main" data-fps="30" data-duration="20">` +
      `<div id="a" class="clip" data-start="0" data-duration="5" data-track-index="0">a</div>` +
      `<div id="b" class="clip" data-start="10" data-duration="5" data-track-index="0">b</div>` +
      `<div id="d" class="clip" data-start="15" data-duration="5" data-track-index="0">d</div>` +
      `</main></body></html>`,
  );
  try {
    const before = TimelineViewSchema.parse(
      await (
        await app.request(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    );
    const response = await app.request(
      `/api/cutroom/projects/${project.id}/commands`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [AGENT_HEADER]: "external",
        },
        body: JSON.stringify({
          expectedRevision: before.revision,
          label: "Close gap",
          commands: [{ type: "closeGap", track: 0, at: 210 }],
        }),
      },
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const after = TimelineViewSchema.parse(await response.json());
    expect(after.agentMarks?.map(({ frame }) => frame)).toEqual([150]);
    expect(after.agentChanges).not.toContain("b");
    expect(after.agentChanges).not.toContain("d");
  } finally {
    await fixture.close();
  }
});

test("non-adjacent ripple deletes record every post-ripple cut frame, and swap or insert-mode insert keeps its clips", async () => {
  const fixture = await projectFixture();
  const { app, store, review } = fixture;
  app.route("/api/cutroom", createTimelineRoutes(store, review));
  const project = await store.create({ name: "Multi-cut ripple and insert" });
  const cards = ["a", "b", "x", "e", "f"].map(
    (id, index) =>
      `<div id="${id}" class="clip" data-start="${index * 5}" data-duration="5" data-track-index="0">${id}</div>`,
  );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body><main data-composition-id="main" data-fps="30" data-duration="25">${cards.join("")}</main></body></html>`,
  );
  const path = `/projects/${project.id}`;
  const read = async () =>
    TimelineViewSchema.parse(
      await (await app.request(`/api/cutroom${path}/timeline`)).json(),
    );
  const agentCommand = async (label: string, commands: unknown[]) => {
    const current = await read();
    const response = await app.request(`/api/cutroom${path}/commands`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [AGENT_HEADER]: "external",
      },
      body: JSON.stringify({
        expectedRevision: current.revision,
        label,
        commands,
      }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    return TimelineViewSchema.parse(await response.json());
  };
  try {
    // Non-adjacent ripple delete: b (150-300) and e (450-600) -> cuts land at 150 and 300.
    const afterTwoCuts = await agentCommand("Ripple delete b and e", [
      { type: "remove", clipIds: ["b", "e"], ripple: true },
    ]);
    expect(afterTwoCuts.agentMarks?.map(({ frame }) => frame)).toEqual([
      150, 300,
    ]);
    expect(afterTwoCuts.agentChanges).not.toContain("x");
    expect(afterTwoCuts.agentChanges).not.toContain("f");

    const reviewStops = async () => {
      const response = await fixture.request(
        `${path}/timeline/changes`,
        "POST",
        {
          view: "review",
        },
      );
      return ReviewChangesSchema.parse(await response.json()).changes.map(
        ({ frames }) => frames,
      );
    };
    expect(await reviewStops()).toEqual([[150, 300]]);
    // Clearing one member must leave both stops available on the shared row.
    const { clipEdits } = await review.clipChanges(project, "index.html");
    await review.acceptChanges(project, clipEdits[0]!.id);
    expect(await reviewStops()).toEqual([[150, 300]]);

    await review.acceptChanges(project);

    // Insert-mode insert ripples downstream clips without marking them, while keeping the new clip.
    const afterInsert = await agentCommand("Insert title at 150", [
      {
        type: "insert",
        mode: "insert",
        track: 0,
        at: 150,
        clip: {
          kind: "title",
          id: "intro",
          duration: 90,
          text: "Intro",
        },
      },
    ]);
    expect(afterInsert.agentChanges).toContain("intro");
    expect(afterInsert.agentChanges).not.toContain("x");
    expect(afterInsert.agentChanges).not.toContain("f");
    expect(afterInsert.agentMarks?.map(({ frame }) => frame)).toEqual([240]);

    await review.acceptChanges(project);

    // A swap combined with a ripple command still keeps both swapped clips in agentChanges.
    const afterSwap = await agentCommand(
      "Ripple remove intro and swap x and f",
      [
        { type: "remove", clipIds: ["intro"], ripple: true },
        { type: "swap", from: "x", to: "f" },
      ],
    );
    expect(afterSwap.agentChanges).toContain("x");
    expect(afterSwap.agentChanges).toContain("f");
  } finally {
    await fixture.close();
  }
});

test("an agent's track volume does not list the clips on other tracks as changed", async () => {
  const fixture = await projectFixture();
  const { app, store, review } = fixture;
  app.route("/api/cutroom", createTimelineRoutes(store, review));
  const project = await store.create({ name: "Track volume" });
  const file = join(project.path, "index.html");
  await writeFile(
    file,
    `<!doctype html><html><body><main data-composition-id="main" data-fps="30" data-duration="10">
<audio id="voice" src="voice.wav" data-start="0" data-duration="10" data-track-index="0"></audio>
<audio id="whoosh" src="whoosh.wav" data-start="2" data-duration="1" data-track-index="1"></audio>
<video id="talk" src="talk.mp4" data-has-audio="true" data-start="0" data-duration="10" data-track-index="2"></video>
</main></body></html>`,
  );
  const path = `/api/cutroom/projects/${project.id}`;
  const edit = async (commands: unknown[]) => {
    const { revision } = TimelineViewSchema.parse(
      await (await app.request(`${path}/timeline`)).json(),
    );
    const response = await app.request(`${path}/commands`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [AGENT_HEADER]: "external",
      },
      body: JSON.stringify({ expectedRevision: revision, commands }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    return TimelineViewSchema.parse(await response.json()).agentChanges;
  };
  try {
    const changed = await edit([
      { type: "setTrack", index: 1, volume: 0.35 },
      { type: "setClip", clipId: "whoosh", volume: 0.5 },
    ]);
    expect(await readFile(file, "utf8")).toMatch(
      /id="voice"[^>]*data-audio-group="cutroom-main-track-0"/,
    );
    expect(changed).toEqual(["whoosh"]);
    expect(
      await edit([{ type: "setClip", clipId: "voice", volume: 0.8 }]),
    ).toEqual(["whoosh", "voice"]);
    // A grade on the video's file does change the video.
    expect(
      await edit([
        {
          type: "setSourceGrade",
          src: "talk.mp4",
          grade: { adjust: { exposure: 0.2 } },
        },
      ]),
    ).toEqual(["whoosh", "voice", "talk"]);
  } finally {
    await fixture.close();
  }
});
