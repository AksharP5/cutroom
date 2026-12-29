import { expect, test } from "bun:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  historyClips,
  historyProjectHtml,
} from "../scripts/bench-history-project";
import { historyCandidate } from "../src/server/projects/history";
import {
  externalHistoryCredential,
  ownerWho,
} from "../src/server/projects/historyActor";
import { readHistorySkips } from "../src/server/projects/historySkips";
import { createProjectStore } from "../src/server/projects/store";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { AGENT_HEADER, AGENT_NAME_HEADER } from "../src/shared/review";
import {
  EDITOR_HISTORY_HEADER,
  TimelineViewSchema,
} from "../src/shared/timeline/schema";
import type { CommandInput } from "../src/shared/timeline/schema";
import { projectFixture } from "./project-fixture";

const titles = `<main data-composition-id="main" data-duration="8" data-fps="30" data-width="640" data-height="360">
${Array.from(
  { length: 4 },
  (_, index) =>
    `  <div id="t${index}" data-start="${index * 2}" data-duration="2" data-track-index="0">Title ${index}</div>`,
).join("\n")}
</main>`;

async function projectWithHistory(html = titles, missingDocument = false) {
  const fixture = await projectFixture();
  fixture.app.route(
    "/api/cutroom",
    createTimelineRoutes(fixture.store, fixture.review),
  );
  const project = await fixture.store.create({ name: "Selective history" });
  const file = join(project.path, "index.html");
  await writeFile(file, html);
  if (missingDocument)
    await rm(join(project.path, "cutroom.json"), { force: true });
  const ledger = await fixture.store.history(project);
  const api = `/api/cutroom/projects/${project.id}`;
  const agent = externalHistoryCredential();
  const request = (path: string, body: unknown, credential?: string) =>
    fixture.app.request(`${api}/${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(credential && {
          [AGENT_HEADER]: credential,
          [AGENT_NAME_HEADER]: "Codex",
        }),
      },
      body: JSON.stringify(body),
    });
  const read = async () =>
    TimelineViewSchema.parse(
      await (await fixture.app.request(`${api}/timeline`)).json(),
    );
  const edit = async (commands: CommandInput[], credential?: string) => {
    const response = await request(
      "commands",
      { expectedRevision: (await read()).revision, commands },
      credential,
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const id = response.headers.get("x-cutroom-history-entry");
    if (!id) throw new Error("The edit did not record a history entry.");
    return id;
  };
  const step = async (
    direction: "undo" | "redo",
    body = {},
    credential?: string,
  ) => {
    const response = await request(`history/${direction}`, body, credential);
    return { status: response.status, body: await response.json() };
  };
  const clip = async (id: string) =>
    (await read()).timeline.clips.find((item) => item.id === id);
  return { fixture, project, file, ledger, agent, edit, read, step, clip };
}

const cut = { type: "remove", clipIds: ["t1"], ripple: true } as const;

test("undo and redo restore a ripple while keeping a later opacity edit on the shifted clip", async () => {
  const { fixture, agent, edit, clip, step, read } = await projectWithHistory();
  try {
    await edit([{ ...cut, clipIds: ["t1"] }]);
    await edit([{ type: "setClip", clipId: "t3", opacity: 0.4 }], agent);
    expect(await clip("t3")).toMatchObject({ start: 120, opacity: 0.4 });
    expect(await step("undo")).toMatchObject({
      status: 200,
      body: { kept: { authors: ["Codex"] } },
    });
    expect(await clip("t1")).toMatchObject({ start: 60, duration: 60 });
    expect(await clip("t3")).toMatchObject({ start: 180, opacity: 0.4 });
    expect((await read()).timeline.duration).toBe(240);
    expect(await step("redo")).toMatchObject({ status: 200 });
    expect(await clip("t1")).toBeUndefined();
    expect(await clip("t3")).toMatchObject({ start: 120, opacity: 0.4 });
    expect((await read()).timeline.duration).toBe(180);
  } finally {
    await fixture.close();
  }
});

test("owner Undo and Redo keep an agent's rename on a different track", async () => {
  const { fixture, agent, edit, read, step } = await projectWithHistory();
  const trackNames = async () =>
    (await read()).timeline.tracks.map(({ index, name }) => [index, name]);
  try {
    await edit([
      { type: "setTrack", index: 0, name: "Picture" },
      { type: "setTrack", index: 1, kind: "audio", name: "Sound" },
    ]);
    await edit([{ type: "setTrack", index: 0, name: "Interview" }]);
    await edit([{ type: "setTrack", index: 1, name: "Dialogue" }], agent);

    expect(await step("undo")).toMatchObject({ status: 200 });
    expect(await trackNames()).toEqual([
      [0, "Picture"],
      [1, "Dialogue"],
    ]);
    expect(await step("redo")).toMatchObject({ status: 200 });
    expect(await trackNames()).toEqual([
      [0, "Interview"],
      [1, "Dialogue"],
    ]);
  } finally {
    await fixture.close();
  }
});

test("Redo works after the first opacity change on another clip", async () => {
  const { fixture, agent, edit, clip, step } = await projectWithHistory();
  try {
    await edit([{ type: "setClip", clipId: "t0", opacity: 0.4 }]);
    expect(await step("undo")).toMatchObject({ status: 200 });
    await edit([{ type: "setClip", clipId: "t1", opacity: 0.7 }], agent);
    expect(await step("redo")).toMatchObject({ status: 200 });
    expect(await clip("t0")).toMatchObject({ opacity: 0.4 });
    expect(await clip("t1")).toMatchObject({ opacity: 0.7 });
  } finally {
    await fixture.close();
  }
});

test("undo and redo of a project's first edit keep a track an agent renamed since", async () => {
  const { fixture, agent, edit, clip, read, step } = await projectWithHistory();
  const names = async () =>
    (await read()).timeline.tracks.map(({ name }) => name);
  try {
    const fade = await edit([{ type: "setClip", clipId: "t0", opacity: 0.4 }]);
    await edit([{ type: "setTrack", index: 0, name: "Titles" }], agent);
    expect(await step("undo", { entryId: fade })).toMatchObject({
      status: 200,
    });
    expect((await clip("t0"))?.opacity ?? 1).toBe(1);
    expect(await names()).toEqual(["Titles"]);
    expect(await step("redo")).toMatchObject({ status: 200 });
    expect(await clip("t0")).toMatchObject({ opacity: 0.4 });
    expect(await names()).toEqual(["Titles"]);
  } finally {
    await fixture.close();
  }
});

test("Redo still brings back a track name after an agent's first edit", async () => {
  const { fixture, agent, edit, clip, read, step } = await projectWithHistory();
  try {
    await edit([{ type: "setTrack", index: 0, name: "Titles" }]);
    expect(await step("undo")).toMatchObject({ status: 200 });
    await edit([{ type: "setClip", clipId: "t1", opacity: 0.7 }], agent);
    expect(await step("redo")).toMatchObject({ status: 200 });
    expect((await read()).timeline.tracks[0]?.name).toBe("Titles");
    expect(await clip("t1")).toMatchObject({ opacity: 0.7 });
  } finally {
    await fixture.close();
  }
});

test.each([
  { agentClip: "t1", standing: "Title 1", status: 200 },
  { agentClip: "t0", standing: "Owner", status: 409 },
])(
  "Undo after later edits return the file to the same bytes ($agentClip)",
  async ({ agentClip, standing, status }) => {
    const { fixture, file, agent, edit, step, clip } =
      await projectWithHistory();
    try {
      await edit([{ type: "setClip", clipId: "t0", text: "Owner" }]);
      const ownerBytes = await readFile(file, "utf8");
      await edit(
        [{ type: "setClip", clipId: agentClip, text: "Agent" }],
        agent,
      );
      await edit(
        [{ type: "setClip", clipId: agentClip, text: standing }],
        agent,
      );
      expect(await readFile(file, "utf8")).toBe(ownerBytes);

      expect(await step("undo")).toMatchObject({ status });
      expect((await clip("t0"))?.text).toBe(
        status === 200 ? "Title 0" : "Owner",
      );
      expect((await clip("t1"))?.text).toBe("Title 1");
    } finally {
      await fixture.close();
    }
  },
);

test("an agent cannot undo a clip the owner deliberately moved", async () => {
  const { fixture, agent, edit, clip, step } = await projectWithHistory();
  try {
    await edit(
      [
        {
          type: "insert",
          track: 2,
          at: 30,
          clip: {
            kind: "title",
            id: "agent-title",
            text: "Agent",
            duration: 30,
          },
        },
      ],
      agent,
    );
    const move = await edit([
      { type: "move", clipIds: ["agent-title"], by: 120 },
    ]);
    expect(await step("undo", {}, agent)).toMatchObject({
      status: 409,
      body: { conflict: { newer: [move] } },
    });
    expect(await clip("agent-title")).toMatchObject({ start: 150 });
    expect(await step("undo")).toMatchObject({ status: 200 });
    expect(await clip("agent-title")).toMatchObject({ start: 30 });
  } finally {
    await fixture.close();
  }
});

test("an owner can undo the insertion of a clip that slid with an agent ripple", async () => {
  const { fixture, agent, edit, clip, step } = await projectWithHistory();
  try {
    await edit([
      {
        type: "insert",
        track: 0,
        at: 300,
        clip: { kind: "title", id: "owner-title", text: "Owner", duration: 30 },
      },
    ]);
    await edit([{ ...cut, clipIds: ["t1"] }], agent);
    expect(await clip("owner-title")).toMatchObject({ start: 240 });
    expect(await step("undo")).toMatchObject({ status: 200 });
    expect(await clip("owner-title")).toBeUndefined();
    expect(await clip("t3")).toMatchObject({ start: 120 });
  } finally {
    await fixture.close();
  }
});

test("Skip advances past an outside-write conflict and persists after reopening", async () => {
  const { fixture, project, file, ledger, agent, edit, clip, step } =
    await projectWithHistory();
  try {
    const prior = await edit([{ type: "setClip", clipId: "t0", opacity: 0.7 }]);
    const blocked = await edit([
      { type: "setClip", clipId: "t1", text: "Owner" },
    ]);
    const before = (await readFile(file, "utf8")).replace(
      ">Owner<",
      ">Outside<",
    );
    await writeFile(file, before);
    await ledger.checkpoint();
    expect(await step("undo")).toMatchObject({
      status: 409,
      body: { conflict: { skipEntryId: blocked } },
    });
    expect(
      await step("undo", { entryId: blocked, skip: true }, agent),
    ).toMatchObject({ status: 409 });
    expect(await step("undo", { entryId: blocked, skip: true })).toMatchObject({
      status: 200,
      body: {
        skipped: { id: blocked, label: expect.stringContaining("Owner") },
        entry: null,
      },
    });
    expect(await readFile(file, "utf8")).toBe(before);
    expect(
      historyCandidate(
        ledger.list(),
        "undo",
        ownerWho,
        await readHistorySkips(project),
      )?.id,
    ).toBe(prior);
    await fixture.store.close();
    const reopened = await createProjectStore({
      dataDir: fixture.store.dataDir,
      projectsDir: fixture.store.projectsDir,
    });
    try {
      const history = await reopened.history(project);
      expect(
        historyCandidate(
          history.list(),
          "undo",
          ownerWho,
          await readHistorySkips(project),
        )?.id,
      ).toBe(prior);
      expect(await readFile(file, "utf8")).toBe(before);
    } finally {
      await reopened.close();
    }
  } finally {
    await fixture.close();
  }
});

/**
 * An owner ripple at 1,038 clips, then `count` agent trims that each depend on it, with `between`
 * fades of another clip before each.
 */
async function rippleWithDependentTrims(count: number, between = 0) {
  const history = await projectWithHistory(historyProjectHtml);
  const { project, agent, edit, read } = history;
  await writeFile(
    join(project.path, "talk.mp4"),
    "synthetic fixture with authored timing",
  );
  const original = (await read()).timeline;
  expect(original.clips.length).toBe(historyClips);
  await edit([{ type: "remove", clipIds: ["talk-3"], ripple: true }]);
  for (let index = 0; index < count; index++) {
    for (let fade = 1; fade <= between; fade++)
      await edit([
        {
          type: "setClip",
          clipId: "title-0",
          opacity: (index * between + fade) / 100,
        },
      ]);
    const clipId = `title-${index + 20}`;
    const { start } = (await read()).timeline.clips.find(
      ({ id }) => id === clipId,
    )!;
    await edit([{ type: "trim", clipId, edge: "end", to: start + 90 }], agent);
  }
  return { ...history, original };
}

/** Presses Undo, then the offered Undo all, leaving every file as it was until the confirm. */
async function undoAll(
  history: Awaited<ReturnType<typeof rippleWithDependentTrims>>,
  count: number,
) {
  const { file, ledger, step } = history;
  const standing = await readFile(file, "utf8");
  const head = ledger.list().at(-1)?.id;
  const refusal = await step("undo");
  expect(refusal.status).toBe(409);
  const group = refusal.body.conflict.undoTogether;
  expect(group.withEntries).toHaveLength(count);
  expect(await readFile(file, "utf8")).toBe(standing);
  expect(ledger.list().at(-1)?.id).toBe(head);
  expect(await step("undo", group)).toMatchObject({ status: 200 });
}

for (const count of [3, 5, 10])
  test(`Undo all ${count} dependent edits is offered and applied at 1,038 clips`, async () => {
    const history = await rippleWithDependentTrims(count);
    try {
      await undoAll(history, count);
      expect((await history.read()).timeline.clips).toEqual(
        history.original.clips,
      );
    } finally {
      await history.fixture.close();
    }
  }, 60_000);

test("ten dependent edits spread among unrelated ones are offered and undone together at 1,038 clips", async () => {
  const history = await rippleWithDependentTrims(10, 4);
  const { fixture, agent, edit, ledger, original, read, step } = history;
  try {
    await edit([{ type: "setClip", clipId: "title-1", opacity: 0.5 }], agent);
    const ripple = ledger
      .list()
      .find(({ label }) => label === "Ripple deleted clips")!;
    const { status, body } = await step("undo", { entryId: ripple.id });
    expect(status).toBe(409);
    const group = body.conflict.undoTogether;
    expect(group?.withEntries).toHaveLength(10);
    expect(await step("undo", group)).toMatchObject({ status: 200 });
    const faded = new Map([
      ["title-0", 0.4],
      ["title-1", 0.5],
    ]);
    expect((await read()).timeline.clips).toEqual(
      original.clips.map((clip) => ({
        ...clip,
        opacity: faded.get(clip.id) ?? clip.opacity,
      })),
    );
  } finally {
    await fixture.close();
  }
}, 60_000);

test("three projects find and apply their groups at the same time", async () => {
  const histories = await Promise.all(
    [5, 5, 5].map((count) => rippleWithDependentTrims(count)),
  );
  try {
    await Promise.all(histories.map((history) => undoAll(history, 5)));
    for (const history of histories)
      expect((await history.read()).timeline.clips).toEqual(
        history.original.clips,
      );
  } finally {
    await Promise.all(histories.map(({ fixture }) => fixture.close()));
  }
}, 120_000);

test("selective ripple restore keeps linked picture and sound, a dissolve, and local keyframes", async () => {
  const src = `<main data-composition-id="main" data-duration="20" data-fps="30" data-width="640" data-height="360">
${Array.from({ length: 4 }, (_, index) => {
  const timing = `data-start="${index * 5}" data-duration="5" data-media-start="${1 + index * 2}" data-link="link-${index}"`;
  return `  <video id="shot-${index}" src="shot.mp4" muted ${timing} data-track-index="0"></video>
  <audio id="sound-${index}" src="shot.mp4" ${timing} data-track-index="1"></audio>`;
}).join("\n")}
</main>`;
  const { fixture, agent, edit, read, step } = await projectWithHistory(src);
  try {
    await edit([
      {
        type: "setTransition",
        from: "shot-2",
        to: "shot-3",
        transition: { duration: 10 },
      },
      {
        type: "setKeyframe",
        clipId: "shot-3",
        property: "rotation",
        frame: 20,
        value: 12,
      },
    ]);
    const original = (await read()).timeline.clips;
    const ending = original.find(({ id }) => id === "shot-3")!;
    expect(ending.transitionIn?.duration).toBe(10);
    expect(ending.keyframes?.rotation).toBeDefined();

    await edit([{ type: "remove", clipIds: ["shot-0"], ripple: true }]);
    await edit([{ type: "setClip", clipId: "shot-3", opacity: 0.4 }], agent);
    expect(await step("undo")).toMatchObject({ status: 200 });
    expect((await read()).timeline.clips).toEqual(
      original.map((item) =>
        item.id === "shot-3" ? { ...item, opacity: 0.4 } : item,
      ),
    );
  } finally {
    await fixture.close();
  }
});

test.each<{ field: string; commands: CommandInput[] }>([
  {
    field: "opacity",
    commands: [0.4, 0.6, 0.4].map((opacity) => ({
      type: "setClip",
      clipId: "t3",
      opacity,
    })),
  },
  {
    field: "place",
    commands: [40, 20, -20].map((by) => ({
      type: "move",
      clipIds: ["t3"],
      by,
    })),
  },
])(
  "Undo leaves a $field an agent changed and set back to the same value",
  async ({ commands: [first, second, third] }) => {
    const { fixture, agent, edit, step, clip } = await projectWithHistory();
    try {
      const original = await clip("t3");
      const owner = await edit([first!]);
      const standing = await clip("t3");
      const away = await edit([second!], agent);
      const back = await edit([third!], agent);
      await edit([{ type: "setClip", clipId: "t1", opacity: 0.3 }], agent);
      expect(await clip("t3")).toEqual(standing);
      const { status, body } = await step("undo", { entryId: owner });
      expect(status).toBe(409);
      expect(await clip("t3")).toEqual(standing);
      expect(body.conflict.undoTogether.withEntries).toEqual([back, away]);
      expect(await step("undo", body.conflict.undoTogether)).toMatchObject({
        status: 200,
      });
      expect(await clip("t3")).toEqual(original);
      expect(await clip("t1")).toMatchObject({ opacity: 0.3 });
    } finally {
      await fixture.close();
    }
  },
);

test.each<{ edit: string; command: CommandInput }>([
  { edit: "a move", command: { type: "move", clipIds: ["t3"], by: 30 } },
  {
    edit: "a left trim",
    command: { type: "trim", clipId: "t3", edge: "start", to: 200 },
  },
])(
  "Undo of $edit goes through after an agent's ripples slid the clip away and back",
  async ({ command }) => {
    const { fixture, agent, edit, step, clip } = await projectWithHistory();
    try {
      const original = await clip("t3");
      const owner = await edit([command]);
      const standing = await clip("t3");
      await edit([{ ...cut, clipIds: ["t0"] }], agent);
      await edit(
        [
          {
            type: "insert",
            track: 0,
            at: 0,
            mode: "insert",
            clip: { kind: "title", id: "intro", text: "Intro", duration: 60 },
          },
        ],
        agent,
      );
      expect(await clip("t3")).toEqual(standing);
      expect(await step("undo", { entryId: owner })).toMatchObject({
        status: 200,
      });
      expect(await clip("t3")).toEqual(original);
    } finally {
      await fixture.close();
    }
  },
);

test.each<{ change: string; command: CommandInput }>([
  {
    change: "opacity",
    command: { type: "setClip", clipId: "t3", opacity: 0.4 },
  },
  { change: "text", command: { type: "setClip", clipId: "t3", text: "Owner" } },
  { change: "place", command: { type: "move", clipIds: ["t3"], by: 60 } },
])(
  "undoing a clip's $change after razoring it changes every piece",
  async ({ command }) => {
    const { fixture, edit, step, clip, read } = await projectWithHistory();
    const pieces = async () =>
      (await read()).timeline.clips.filter(({ id }) => id.startsWith("t3"));
    try {
      const original = (await clip("t3"))!;
      const change = await edit([command]);
      const { start } = (await clip("t3"))!;
      await edit([{ type: "split", at: start + 20, clipIds: ["t3"] }]);
      const right = (await pieces())[1]!.id;
      await edit([{ type: "split", at: start + 40, clipIds: [right] }]);
      const cut = await pieces();

      for (let round = 0; round < 2; round++) {
        expect(await step("undo", { entryId: change })).toMatchObject({
          status: 200,
        });
        const undone = await pieces();
        expect(undone).toHaveLength(3);
        for (const [index, piece] of undone.entries())
          expect(piece).toMatchObject({
            start: original.start + index * 20,
            opacity: original.opacity,
            text: original.text,
          });
        expect(await step("redo")).toMatchObject({ status: 200 });
        expect(await pieces()).toEqual(cut);
      }
      expect(await step("undo", { entryId: change })).toMatchObject({
        status: 200,
      });
      for (let razor = 0; razor < 2; razor++)
        expect(await step("undo")).toMatchObject({ status: 200 });
      expect(await clip("t3")).toEqual(original);
      expect(await pieces()).toHaveLength(1);
    } finally {
      await fixture.close();
    }
  },
);

test("undoing a move brings back pieces a later ripple slid", async () => {
  const { fixture, edit, step, read } = await projectWithHistory();
  const starts = async () =>
    (await read()).timeline.clips
      .filter(({ id }) => id.startsWith("t3"))
      .map(({ start }) => start);
  try {
    const move = await edit([{ type: "move", clipIds: ["t3"], by: 60 }]);
    const [start] = await starts();
    await edit([{ type: "split", at: start! + 40, clipIds: ["t3"] }]);
    await edit([{ type: "split", at: start! + 20, clipIds: ["t3"] }]);
    await edit([
      { type: "removeRange", from: start! + 5, to: start! + 10, ripple: true },
    ]);
    const cut = await starts();
    expect(cut).toEqual([start!, start! + 15, start! + 35]);
    expect(await step("undo", { entryId: move })).toMatchObject({
      status: 200,
    });
    expect(await starts()).toEqual(cut.map((at) => at - 60));
  } finally {
    await fixture.close();
  }
});

test("undoing a fade leaves a razored piece an agent faded since", async () => {
  const { fixture, agent, edit, step, clip, read } = await projectWithHistory();
  try {
    const fade = await edit([{ type: "setClip", clipId: "t0", opacity: 0.4 }]);
    await edit([{ type: "split", at: 30, clipIds: ["t0"] }]);
    const right = (await read()).timeline.clips.find(
      ({ start }) => start === 30,
    )!.id;
    await edit([{ type: "setClip", clipId: right, opacity: 0.7 }], agent);
    expect(await step("undo", { entryId: fade })).toMatchObject({
      status: 200,
    });
    expect((await clip("t0"))?.opacity ?? 1).toBe(1);
    expect(await clip(right)).toMatchObject({ opacity: 0.7 });
  } finally {
    await fixture.close();
  }
});

test("an agent's blocked undo names who made the edit in its way", async () => {
  const { fixture, agent, edit, step, read } = await projectWithHistory();
  try {
    const fade = await edit(
      [{ type: "setClip", clipId: "t0", opacity: 0.3 }],
      agent,
    );
    await edit([{ type: "setClip", clipId: "t0", opacity: 0.6 }]);
    const saved = await read();
    expect(await step("undo", { entryId: fade }, agent)).toMatchObject({
      status: 409,
      body: {
        error: expect.stringContaining("The owner made a related edit"),
        conflict: {
          blocking: [{ author: { kind: "person", name: "The owner" } }],
        },
      },
    });
    expect(await read()).toEqual(saved);

    await edit([{ type: "setClip", clipId: "t0", opacity: 0.8 }], agent);
    expect(await step("undo", { entryId: fade }, agent)).toMatchObject({
      status: 409,
      body: { error: expect.stringContaining("You made a related edit") },
    });
  } finally {
    await fixture.close();
  }
});

test("a value an agent set again is kept on a clip whose name has a < in it", async () => {
  const { fixture, agent, edit, step, clip } = await projectWithHistory(
    titles.replace('id="t1"', 'id="t1" data-label="1 < 2"'),
  );
  try {
    const fade = await edit([{ type: "setClip", clipId: "t1", opacity: 0.4 }]);
    await edit([{ type: "setClip", clipId: "t1", opacity: 0.7 }], agent);
    const back = await edit(
      [{ type: "setClip", clipId: "t1", opacity: 0.4 }],
      agent,
    );
    await edit([{ type: "setClip", clipId: "t2", opacity: 0.6 }], agent);
    const { status, body } = await step("undo", { entryId: fade });
    expect(status).toBe(409);
    expect(body.conflict.newer).toContain(back);
    expect(await clip("t1")).toMatchObject({ opacity: 0.4 });
  } finally {
    await fixture.close();
  }
});

test("an undone split isn't taken for the edit in the way of an earlier delete", async () => {
  const { fixture, edit, ledger, read, step } = await projectWithHistory(
    titles.replace(
      /<div (id="t\d")(.*)>Title \d<\/div>/g,
      '<video $1 src="shot.mp4" muted$2 data-media-start="0"></video>',
    ),
  );
  const change = async (direction: "undo" | "redo", body: object) =>
    expect(await step(direction, body)).toMatchObject({ status: 200 });
  try {
    const first = await edit([
      { type: "split", at: 174, clipIds: ["t2"], ids: { t2: ["end"] } },
    ]);
    const title = await edit([
      {
        type: "insert",
        track: 2,
        at: 120,
        clip: { kind: "title", id: "title", text: "Title", duration: 30 },
      },
    ]);
    await change("undo", { entryId: first });
    await change("undo", { entryId: title });
    const before = (await read()).timeline.clips;
    const split = await edit([
      { type: "split", at: 15, clipIds: ["t0"], ids: { t0: ["piece"] } },
    ]);
    await change("redo", {
      entryId: ledger.list().find(({ undoes }) => undoes === title)!.id,
    });
    const removed = await edit([
      { type: "remove", clipIds: ["t3"], ripple: true },
    ]);
    await change("undo", { entryId: split });
    const move = await edit([
      { type: "move", clipIds: ["t2"], by: 36, trackBy: 0, mode: "place" },
    ]);
    const { status, body } = await step("undo", { entryId: removed });
    expect(status).toBe(409);
    expect(body.conflict.undoTogether?.withEntries).toEqual([move]);
    await change("undo", body.conflict.undoTogether);
    const clips = (await read()).timeline.clips;
    expect(clips.filter(({ id }) => id !== "title")).toEqual(before);
  } finally {
    await fixture.close();
  }
});

const opacity = (clipId: string, value: number): CommandInput => ({
  type: "setClip",
  clipId,
  opacity: value,
});
const rename = (index: number, name: string): CommandInput => ({
  type: "setTrack",
  index,
  name,
});
const twoTracks: CommandInput[] = [
  rename(0, "Picture"),
  { type: "setTrack", index: 1, kind: "audio", name: "Sound" },
];

test.each([
  {
    value: "opacity",
    start: [opacity("t0", 0.9), opacity("t1", 0.9)],
    set: [opacity("t0", 0.3), opacity("t0", 0.6)],
    elsewhere: [opacity("t1", 0.5), opacity("t1", 0.9)],
  },
  {
    value: "track name",
    start: twoTracks,
    set: [rename(0, "Interview"), rename(0, "Host")],
    elsewhere: [rename(1, "Dialogue"), rename(1, "Sound")],
  },
])(
  "undoing one $value with the edit in its way keeps one changed and set back elsewhere",
  async ({ start, set, elsewhere }) => {
    const { fixture, edit, read, step } = await projectWithHistory();
    try {
      await edit([...start]);
      const { timeline } = await read();
      const first = await edit([set[0]!]);
      const inTheWay = await edit([set[1]!]);
      for (const command of elsewhere) await edit([command]);
      const { status, body } = await step("undo", { entryId: first });
      expect(status).toBe(409);
      expect(body.conflict.undoTogether?.withEntries).toEqual([inTheWay]);
      expect(await step("undo", body.conflict.undoTogether)).toMatchObject({
        status: 200,
      });
      expect((await read()).timeline).toEqual(timeline);
    } finally {
      await fixture.close();
    }
  },
);

test.each([
  {
    value: "track name",
    start: twoTracks,
    set: [
      rename(0, "Interview"),
      rename(0, "Host"),
      rename(0, "Interview"),
      rename(1, "Dialogue"),
    ],
  },
  {
    value: "opacity",
    start: [opacity("t0", 0.9), opacity("t1", 0.9)],
    set: [
      opacity("t0", 0.3),
      opacity("t0", 0.6),
      opacity("t0", 0.3),
      opacity("t1", 0.5),
    ],
  },
])(
  "undoing an old $value keeps a later one set to the same, also once all were undone and redone",
  async ({ start, set }) => {
    const { fixture, edit, read, step } = await projectWithHistory();
    try {
      await edit([...start]);
      const ids: string[] = [];
      for (const command of set) ids.push(await edit([command]));
      const [first, between, again] = ids;
      const saved = await read();
      const refused = async () => {
        const { status, body } = await step("undo", { entryId: first });
        expect(status).toBe(409);
        expect(body.conflict.undoTogether?.withEntries).toEqual([
          again,
          between,
        ]);
        expect((await read()).timeline).toEqual(saved.timeline);
      };
      await refused();
      for (const direction of ["undo", "redo"] as const)
        for (const _ of ids)
          expect(await step(direction)).toMatchObject({ status: 200 });
      await refused();
    } finally {
      await fixture.close();
    }
  },
);

test("a blocked undo names the edit in its way, not a later one to another clip", async () => {
  const { fixture, agent, edit, step } = await projectWithHistory();
  try {
    const fade = await edit(
      [{ type: "setClip", clipId: "t0", opacity: 0.3 }],
      agent,
    );
    const inTheWay = await edit([
      { type: "setClip", clipId: "t0", opacity: 0.6 },
    ]);
    await edit([{ type: "setClip", clipId: "t2", opacity: 0.5 }], agent);
    expect(await step("undo", { entryId: fade }, agent)).toMatchObject({
      status: 409,
      body: {
        error: expect.stringContaining("The owner made a related edit"),
        conflict: { newer: [inTheWay] },
      },
    });
  } finally {
    await fixture.close();
  }
});

test.each([0, 1, 2, 3, 7])(
  "Undo both is still offered after the edit in the way was undone and redone (%i edits between)",
  async (between) => {
    const { fixture, agent, edit, step, clip } = await projectWithHistory();
    try {
      const fade = await edit(
        [{ type: "setClip", clipId: "t0", opacity: 0.3 }],
        agent,
      );
      const inTheWay = await edit([
        { type: "setClip", clipId: "t0", opacity: 0.6 },
      ]);
      for (let index = 0; index < between; index++)
        await edit(
          [{ type: "setClip", clipId: "t2", opacity: 0.5 - index / 20 }],
          agent,
        );
      const elsewhere = (await clip("t2"))?.opacity;
      expect(await step("undo")).toMatchObject({ status: 200 });
      expect(await step("redo")).toMatchObject({ status: 200 });
      const { status, body } = await step("undo", { entryId: fade });
      expect(status).toBe(409);
      const group = body.conflict.undoTogether;
      expect(group).toEqual({ entryId: fade, withEntries: [inTheWay] });
      expect(await step("undo", group)).toMatchObject({ status: 200 });
      expect((await clip("t0"))?.opacity ?? 1).toBe(1);
      expect((await clip("t2"))?.opacity).toBe(elsewhere);
    } finally {
      await fixture.close();
    }
  },
);

test.each([0, 1, 2, 3, 7])(
  "a grouped undo leaves out an edit elsewhere that was undone and redone (%i edits between)",
  async (between) => {
    const { fixture, edit, step, clip } = await projectWithHistory();
    try {
      const fade = await edit([
        { type: "setClip", clipId: "t0", opacity: 0.6 },
      ]);
      const turn = await edit([
        { type: "setClip", clipId: "t0", x: 7, rotation: 34 },
      ]);
      const elsewhere = await edit([
        { type: "setClip", clipId: "t1", opacity: 0.2 },
      ]);
      for (let index = 0; index < between; index++)
        await edit([
          { type: "setClip", clipId: "t2", opacity: 0.5 - index / 20 },
        ]);
      const again = await edit([
        { type: "setClip", clipId: "t0", opacity: 0.4 },
      ]);
      const undo = await step("undo", { entryId: elsewhere });
      expect(undo.status).toBe(200);
      expect(await step("redo", { entryId: undo.body.entry.id })).toMatchObject(
        { status: 200 },
      );
      const { body } = await step("undo", { entryId: fade });
      expect(body.conflict.undoTogether?.withEntries).toEqual([again, turn]);
      expect(await step("undo", body.conflict.undoTogether)).toMatchObject({
        status: 200,
      });
      expect((await clip("t0"))?.opacity ?? 1).toBe(1);
      expect(await clip("t1")).toMatchObject({ opacity: 0.2 });
    } finally {
      await fixture.close();
    }
  },
);

test.each([0, 1, 2, 3, 7])(
  "a blocked undo passes over edits that were undone since (%i edits between)",
  async (between) => {
    const { fixture, edit, step, clip } = await projectWithHistory();
    try {
      const title = await edit([
        { type: "setClip", clipId: "t0", text: "One", opacity: 0.3 },
      ]);
      const fade = await edit([
        { type: "setClip", clipId: "t0", opacity: 0.6 },
      ]);
      const rename = await edit([
        { type: "setClip", clipId: "t0", text: "Two" },
      ]);
      expect(await step("undo", { entryId: fade })).toMatchObject({
        status: 200,
      });
      for (let index = 0; index <= between; index++)
        await edit([
          { type: "setClip", clipId: "t2", opacity: 0.5 - index / 20 },
        ]);
      const elsewhere = (await clip("t2"))?.opacity;
      expect(await step("undo", { entryId: title })).toMatchObject({
        status: 409,
        body: { conflict: { undoTogether: { withEntries: [rename] } } },
      });
      expect(await step("undo", { entryId: rename })).toMatchObject({
        status: 200,
      });
      const again = await edit([
        { type: "setClip", clipId: "t0", opacity: 0.8 },
      ]);
      const { body } = await step("undo", { entryId: title });
      expect(body.conflict.undoTogether?.withEntries).toEqual([again]);
      expect(await step("undo", body.conflict.undoTogether)).toMatchObject({
        status: 200,
      });
      expect(await clip("t0")).toMatchObject({ text: "Title 0" });
      expect((await clip("t2"))?.opacity).toBe(elsewhere);
    } finally {
      await fixture.close();
    }
  },
);

test("the editor revalidates Undo for its author, including Skip without a new entry", async () => {
  const { fixture, project, agent, edit } = await projectWithHistory();
  const path = `/api/cutroom/projects/${project.id}/history`;
  const headers = { [EDITOR_HISTORY_HEADER]: "1" };
  try {
    const older = await edit([{ type: "setClip", clipId: "t0", opacity: 0.3 }]);
    const latest = await edit([
      { type: "setClip", clipId: "t1", opacity: 0.6 },
    ]);
    const other = await edit(
      [{ type: "setClip", clipId: "t2", opacity: 0.7 }],
      agent,
    );
    const response = await fixture.app.request(path, { headers });
    const entries = [older, latest, other].map((id) => ({ id, undone: false }));
    const before = await response.json();
    expect(before.entries).toEqual(entries);
    expect(before.nextUndo.id).toBe(latest);
    const etag = response.headers.get("etag")!;
    const refresh = (who?: Record<string, string>) =>
      fixture.app.request(path, {
        headers: { ...headers, "if-none-match": etag, ...who },
      });
    expect((await refresh()).status).toBe(304);
    const agentRead = await refresh({ [AGENT_HEADER]: agent });
    expect((await agentRead.json()).nextUndo.id).toBe(other);

    const skipped = await fixture.app.request(path + "/undo", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ entryId: latest, skip: true }),
    });
    const { history } = await skipped.json();
    expect(history.nextUndo.id).toBe(older);
    expect(history.entries).toEqual([
      entries[0],
      { ...entries[1], skipped: true },
      entries[2],
    ]);
    expect(await (await refresh()).json()).toEqual(history);
    const full = await (await fixture.app.request(path)).json();
    expect(full.entries[0].files).not.toHaveLength(0);
  } finally {
    await fixture.close();
  }
});

test("history names the owner for agents and says You only to the owner", async () => {
  const { fixture, project, agent, edit, step } = await projectWithHistory();
  const authors = async (credential?: string) => {
    const response = await fixture.app.request(
      `/api/cutroom/projects/${project.id}/history?limit=20`,
      {
        headers: credential
          ? { [AGENT_HEADER]: credential, [AGENT_NAME_HEADER]: "Codex" }
          : {},
      },
    );
    const { entries } = await response.json();
    return entries
      .slice(-2)
      .map(({ author, mine }: { author: unknown; mine: boolean }) => ({
        author,
        mine,
      }));
  };
  try {
    const fade = await edit(
      [{ type: "setClip", clipId: "t0", opacity: 0.3 }],
      agent,
    );
    await edit([{ type: "setClip", clipId: "t1", opacity: 0.6 }]);
    const codex = { kind: "agent", name: "Codex" };
    expect(await authors(agent)).toEqual([
      { author: codex, mine: true },
      { author: { kind: "person", name: "The owner" }, mine: false },
    ]);
    expect(await authors()).toEqual([
      { author: codex, mine: false },
      { author: { kind: "person", name: "You" }, mine: true },
    ]);
    expect(await step("undo", { entryId: fade }, agent)).toMatchObject({
      status: 200,
      body: { kept: { count: 1, authors: ["The owner"] } },
    });
  } finally {
    await fixture.close();
  }
});

test("an agent with nothing to undo hears that the owner made the last change", async () => {
  const { fixture, agent, edit, step } = await projectWithHistory();
  try {
    await edit([{ type: "setClip", clipId: "t0", opacity: 0.3 }]);
    expect(await step("undo", {}, agent)).toMatchObject({
      status: 200,
      body: {
        entry: null,
        message: "Nothing of yours to undo. The owner made the last change.",
      },
    });
  } finally {
    await fixture.close();
  }
});

test("a same-name MCP session is named separately and cannot reverse the other session", async () => {
  const { fixture, agent, edit, step } = await projectWithHistory();
  try {
    await edit(
      [{ type: "setClip", clipId: "t0", opacity: 0.3 }],
      externalHistoryCredential(),
    );
    expect(await step("undo", {}, agent)).toMatchObject({
      status: 200,
      body: {
        entry: null,
        message:
          "Nothing of yours to undo. Another Codex session made the last change.",
      },
    });
  } finally {
    await fixture.close();
  }
});

test("the first ripple in an imported project records creation of its timeline settings", async () => {
  const { fixture, project, file, ledger, edit, step } =
    await projectWithHistory(titles, true);
  try {
    const id = await edit([{ ...cut, clipIds: ["t1"] }]);
    expect(ledger.list().find((entry) => entry.id === id)).toMatchObject({
      files: expect.arrayContaining([
        expect.objectContaining({ path: "index.html" }),
        expect.objectContaining({
          path: "cutroom.json",
          before: null,
          after: expect.any(String),
        }),
      ]),
    });
    expect(await step("undo")).toMatchObject({ status: 200 });
    expect(await Bun.file(join(project.path, "cutroom.json")).exists()).toBe(
      false,
    );
    expect(await readFile(file, "utf8")).toBe(titles);
    expect(await step("redo")).toMatchObject({ status: 200 });
    expect(await Bun.file(join(project.path, "cutroom.json")).exists()).toBe(
      true,
    );
  } finally {
    await fixture.close();
  }
});

test("selective planning leaves the engine free, and an advanced owner target is refused", async () => {
  const { fixture, file, ledger, agent, edit, step } =
    await projectWithHistory();
  const blocked = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const readBlob = ledger.readBlob;
  let reads = 0;
  let pending: ReturnType<typeof step> | undefined;
  try {
    const first = await edit([{ type: "setClip", clipId: "t0", opacity: 0.6 }]);
    await edit([{ type: "setClip", clipId: "t1", text: "Agent" }], agent);
    ledger.readBlob = async (hash) => {
      if (reads++ === 0) {
        blocked.resolve();
        await proceed.promise;
      }
      return readBlob(hash);
    };
    pending = step("undo", { expectedEntryId: first });
    await blocked.promise;
    const window = await ledger.beginWindow(
      ownerWho,
      "Other tab wrote during planning",
    );
    const standing = (await readFile(file, "utf8")).replace(
      ">Title 2<",
      ">Other tab<",
    );
    await writeFile(file, standing);
    await window.close();
    proceed.resolve();
    expect(await pending).toMatchObject({
      status: 409,
      body: { code: "history-advanced" },
    });
    expect(await readFile(file, "utf8")).toBe(standing);
    expect(ledger.list().some(({ undoes }) => undoes === first)).toBe(false);
  } finally {
    proceed.resolve();
    await pending;
    ledger.readBlob = readBlob;
    await fixture.close();
  }
});
