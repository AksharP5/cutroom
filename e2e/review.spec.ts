import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, test } from "./fixtures";
import { agentTurn, playSession } from "./agent-turn";
import {
  AnnotationSchema,
  ProjectSchema,
  SourceSchema,
} from "../src/shared/project";
import { ReviewItemSchema } from "../src/shared/review";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { historyStep, readRow } from "./menus";

test("an invalid clip envelope keeps the picture, Review, and Undo usable", async ({
  page,
  request,
}, info) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Audio source recovery" },
      })
    ).json(),
  );
  const path = `/api/cutroom/projects/${project.id}/source`;
  const read = async () =>
    SourceSchema.parse(await (await request.get(path)).json());
  const original = (await read()).content;
  await mkdir(join(project.path, "compositions"), { recursive: true });
  await writeFile(
    join(project.path, "compositions", "intro.html"),
    '<template><main data-composition-id="intro" data-duration="5" data-width="640" data-height="360"><div id="scene-title" data-start="0" data-duration="5">A valid scene</div></main></template>',
  );
  const save = async (content: string, agent = false) => {
    const result = await request.put(path, {
      ...(agent && { headers: { "x-cutroom-agent": "external" } }),
      data: {
        path: "index.html",
        expectedVersion: (await read()).version,
        content,
      },
    });
    expect(result.status(), await result.text()).toBe(200);
  };

  await page.goto(`/#project/${project.id}`);
  const headline = page.frameLocator("iframe[data-live]").locator("#headline");
  await expect(headline).toHaveText("Audio source recovery");
  const corrected = original.replaceAll(
    "Audio source recovery",
    "Updated picture",
  );
  await save(corrected, true);
  await save(
    corrected.replace(
      "</main>",
      `<audio id="voice" src="voice.wav" data-start="0" data-duration="1" data-hidden data-automation='{"version":1,"lanes":[{"target":"rate","points":null}]}'></audio></main>`,
    ),
  );
  await expect(headline).toHaveText("Updated picture");
  await expect(
    page.getByText(/Clip voice has invalid audio automation/).first(),
  ).toBeVisible();
  const openReview = () =>
    page.getByRole("button", { name: "Review", exact: true }).click();
  const changes = page.getByRole("list", { name: "Agent changes" });
  const accept = page.getByRole("button", { name: "Accept all agent changes" });
  await openReview();
  await expect(changes).toContainText("Edited index.html composition");
  await expect(accept).toBeVisible();
  await expect
    .poll(() => readRow(page, "Project", /^Undo/))
    .toMatchObject({ enabled: true });
  await page.screenshot({
    path: info.outputPath("invalid-source-review.png"),
    animations: "disabled",
  });

  await page.reload();
  await expect(headline).toHaveText("Updated picture");
  await openReview();
  await expect(changes).toContainText("Edited index.html composition");
  const media = page.getByRole("region", { name: "Media" });
  await media.getByRole("button", { name: /^Compositions/ }).click();
  const compositions = media.getByRole("list", { name: "Compositions" });
  await compositions
    .locator('[data-path="compositions/intro.html"]')
    .dblclick();
  const breadcrumb = page.getByRole("navigation", { name: "Composition" });
  await expect(breadcrumb).toContainText("intro");
  await expect(
    page.frameLocator("iframe[data-live]").locator("#scene-title"),
  ).toHaveText("A valid scene");
  await expect(
    page.getByText(/Clip voice has invalid audio automation/),
  ).toHaveCount(0);
  await breadcrumb
    .getByRole("button", { name: "Audio source recovery" })
    .click();
  await expect(breadcrumb).toHaveCount(0);
  await expect(headline).toHaveText("Updated picture");
  await expect(
    page.getByText(/Clip voice has invalid audio automation/).first(),
  ).toBeVisible();
  await historyStep(page, "Undo");
  await expect(headline).toHaveText("Updated picture");
  await expect(
    page.getByText(/Clip voice has invalid audio automation/),
  ).toHaveCount(0);
  await expect(changes).toContainText("Edited index.html composition");
  await historyStep(page, "Redo");
  await expect(headline).toHaveText("Updated picture");
  await expect(
    page.getByText(/Clip voice has invalid audio automation/).first(),
  ).toBeVisible();
  await expect(accept).toBeVisible();
  await accept.click();
  await page.mouse.move(0, 0);
  await expect(changes).toHaveCount(0);
  await expect(
    page.getByText(/Clip voice has invalid audio automation/).first(),
  ).toBeVisible();
  await save(corrected);
  await expect(headline).toHaveText("Updated picture");
  await expect(page.locator('[data-clip="headline"]')).toBeVisible();
  await expect(
    page.getByText(/Clip voice has invalid audio automation/),
  ).toHaveCount(0);
});

test("review notes stay grouped by state until the owner accepts, answers, or restores them", async ({
  page,
  request,
}) => {
  await page.route("**/api/cutroom/agents/capabilities?**", (route) =>
    route.fulfill({
      json: {
        provider: "codex",
        available: true,
        skills: [],
        models: [],
        mcpServers: [],
      },
    }),
  );
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Review queue" },
      })
    ).json(),
  );
  const base = `/api/cutroom/projects/${project.id}`;
  AnnotationSchema.parse(
    await (
      await request.post(`${base}/annotations`, {
        data: { kind: "comment", body: "Not sent yet", time: 1 },
      })
    ).json(),
  );
  const queued = async (body: string, time: number) =>
    ReviewItemSchema.parse(
      await (
        await request.post(`${base}/review`, { data: { body, time } })
      ).json(),
    ).id;
  const agent = (id: string, data: object) =>
    request.post(`${base}/review/${id}/agent`, { data });
  const done = await queued("Move the title up", 2);
  const withdrawn = await queued("Make the background red", 3);
  const blocked = await queued("Swap the logo", 4);
  await queued("Fade the music out", 5);
  await agent(withdrawn, {
    type: "withdraw",
    reason: "The owner asked to keep the original color.",
  });
  await agent(blocked, {
    type: "block",
    question: "Which logo file should I use?",
  });

  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Review", exact: true }).click();
  const group = (name: string) =>
    page.getByRole("region", { name: `${name} notes`, exact: true });
  const waiting = group("To review").locator(".review-group-head .mono");
  await expect(waiting).toHaveText("1");
  await expect(
    page.locator(".review-group-head h3 > span:first-child"),
  ).toHaveText(["To review", "Queued", "New", "Withdrawn"]);
  await expect(group("Queued").locator(".review-group-head .mono")).toHaveText(
    "2",
  );
  await expect(group("New")).toContainText("Not sent yet");
  await expect(group("Queued")).toContainText("Move the title up");
  await expect(group("Queued")).toContainText("Fade the music out");
  await expect(group("To review")).toContainText(
    "Agent asks: Which logo file should I use?",
  );
  await expect(group("Withdrawn")).toContainText(
    "An outside agent withdrew it: The owner asked to keep the original color.",
  );

  // Agent progress arrives through the project watcher without a reload.
  await agent(done, {
    type: "complete",
    note: "Moved the title up 40px.",
  });
  await expect(group("To review")).toContainText("Moved the title up 40px.");
  await expect(waiting).toHaveText("2");
  await page.getByRole("button", { name: "Agent", exact: true }).click();
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(group("To review")).toBeVisible();
  await page.screenshot({
    path: `${process.env.CUTROOM_E2E_DIR ?? "artifacts"}/review-queue.png`,
  });

  await expect(
    group("To review").getByRole("button", { name: "Reject", exact: true }),
  ).toBeVisible();
  await group("To review")
    .getByRole("button", { name: "Accept", exact: true })
    .click();
  await expect(group("Accepted")).toContainText("Move the title up");
  await expect(waiting).toHaveText("1");
  await expect(group("To review")).not.toContainText("Move the title up");

  await group("To review").getByRole("button", { name: "Answer" }).click();
  await page.getByLabel("Answer the agent").fill("Use the white logo.");
  await page.getByRole("button", { name: "Reply", exact: true }).click();
  await expect(group("Queued")).toContainText("You added: Use the white logo.");
  await expect(waiting).toHaveCount(0);

  await group("Withdrawn")
    .getByRole("button", { name: "Restore to queue" })
    .click();
  await expect(group("Withdrawn")).toHaveCount(0);
  await expect(group("Queued")).toContainText("Make the background red");
});

test("an unreadable review file shows its error without the empty state", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Broken review file" },
      })
    ).json(),
  );
  await mkdir(join(project.path, ".cutroom"), { recursive: true });
  await writeFile(join(project.path, ".cutroom", "review.json"), "{oops");
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Review", exact: true }).click();
  const panel = page.getByRole("region", {
    name: "Review notes",
    exact: true,
  });
  await expect(panel.getByRole("alert")).toContainText("is unreadable");
  await expect(panel.getByText("Nothing to review")).toHaveCount(0);
});

test("the owner can return a stuck claim to the queue", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Stuck claim" },
      })
    ).json(),
  );
  const base = `/api/cutroom/projects/${project.id}`;
  const { id } = ReviewItemSchema.parse(
    await (
      await request.post(`${base}/review`, {
        data: { body: "Trim the last second", time: 4 },
      })
    ).json(),
  );
  await request.post(`${base}/review/${id}/agent`, {
    data: { type: "claim" },
  });
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Review", exact: true }).click();
  const working = page.getByRole("region", {
    name: "Working notes",
    exact: true,
  });
  await working.getByRole("button", { name: "Return to queue" }).click();
  await expect(working).toHaveCount(0);
  await expect(
    page.getByRole("region", { name: "Queued notes", exact: true }),
  ).toContainText("Trim the last second");
});

test("typing a note after a stroke never drives the editor, and another note keeps the typed words", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Note focus" },
      })
    ).json(),
  );
  const range = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    ).timeline.range;
  await page.goto(`/#project/${project.id}`);
  const preview = page.frameLocator("iframe[title='Composition preview']");
  await expect(preview.locator("#headline")).toHaveText("Note focus");
  const now = page.getByRole("button", { name: /^Current time/ });
  const play = page.getByRole("button", { name: "Play", exact: true });
  const note = page.getByLabel("What should change?");

  await page.getByRole("region", { name: "Viewer" }).click();
  await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("i");
  await expect.poll(range).toEqual({ in: 30, out: null });

  await page.keyboard.press("d");
  const canvas = page.getByLabel("Draw on the composition");
  const box = await canvas.boundingBox();
  if (!box) throw new Error("The drawing canvas has no box.");
  await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5, {
    steps: 5,
  });
  await page.mouse.up();
  const untouched = async (text: string) => {
    await expect(note).toHaveValue(text);
    await expect(note).toBeFocused();
    await expect(play).toHaveAttribute("aria-pressed", "false");
    await expect(now).toHaveText("00:00:01:00");
    expect(await page.evaluate(() => document.fullscreenElement)).toBeNull();
    expect(await range()).toEqual({ in: 30, out: null });
  };
  await page.keyboard.type("look in");
  await untouched("look in");

  // Pinning a comment while a note is half written keeps the words and the typing.
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  await page.getByLabel("Pin a comment on the composition").click();
  await page.keyboard.type(" to play");
  await untouched("look in to play");
});

test("owner queue order and withdrawal survive reload, and Accept clears the agent span", async ({
  page,
  request,
}) => {
  await page.route("**/api/cutroom/agents/capabilities?**", (route) =>
    route.fulfill({
      json: {
        provider: "codex",
        available: false,
        skills: [],
        models: [],
        mcpServers: [],
      },
    }),
  );
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Agent change review" },
      })
    ).json(),
  );
  const base = `/api/cutroom/projects/${project.id}`;
  const note = async (body: string) =>
    ReviewItemSchema.parse(
      await (
        await request.post(`${base}/review`, { data: { body, time: 0 } })
      ).json(),
    );
  const first = await note("First note");
  const second = await note("Second note");
  await request.post(`${base}/review/${first.id}/agent`, {
    data: { type: "claim" },
  });
  const before = TimelineViewSchema.parse(
    await (await request.get(`${base}/timeline`)).json(),
  );
  const edited = await request.post(`${base}/commands`, {
    headers: { "x-cutroom-agent": "external" },
    data: {
      expectedRevision: before.revision,
      commands: [
        { type: "setClip", clipId: "headline", label: "Agent opening" },
      ],
    },
  });
  expect(edited.ok()).toBe(true);
  await request.post(`${base}/review/${first.id}/agent`, {
    data: { type: "complete", note: "Renamed headline" },
  });
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Review", exact: true }).click();
  const row = (body: string) =>
    page
      .locator(".review-row")
      .filter({ has: page.locator(".review-row-body", { hasText: body }) });
  await expect(page.locator('[data-agent-span~="headline"]')).toBeVisible();
  await row("First note")
    .getByRole("button", { name: "Move note down" })
    .click();
  await expect(row("First note").locator(".note-pin")).toHaveText("2");
  await page.reload();
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(row("Second note").locator(".note-pin")).toHaveText("1");
  await row("Second note")
    .getByRole("button", { name: "Withdraw", exact: true })
    .click();
  await expect(row("Second note")).toContainText(
    "You withdrew it: Withdrawn in Review.",
  );
  await page.reload();
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(row("Second note")).toContainText(
    "You withdrew it: Withdrawn in Review.",
  );
  await row("First note")
    .getByRole("button", { name: "Accept", exact: true })
    .click();
  await expect(page.locator("[data-agent-span]")).toHaveCount(0);
});

test("Review counts the agent's passes on a chip, then your unsent notes in paper, and the reply opens it", async ({
  page,
  request,
  baseURL,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Review count" },
      })
    ).json(),
  );
  const base = `/api/cutroom/projects/${project.id}`;
  const { revision, timeline } = TimelineViewSchema.parse(
    await (await request.get(`${base}/timeline`)).json(),
  );
  // One agent pass over every clip is one change.
  const client = new Client({ name: "review-count", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
      requestInit: { headers: { origin: baseURL! } },
    }),
  );
  try {
    const edited = await client.callTool({
      name: "timeline_edit",
      arguments: {
        projectId: project.id,
        expectedRevision: revision,
        label: "Fade the cards",
        commands: timeline.clips.map((clip) => ({
          type: "setClip",
          clipId: clip.id,
          opacity: 0.5,
        })),
      },
    });
    expect(edited.isError, JSON.stringify(edited.content)).not.toBe(true);
  } finally {
    await client.close();
  }
  const turn = agentTurn(project.id);
  await playSession(page, [turn.session([turn.ask, turn.reply], "idle")]);
  await page.goto(`/#project/${project.id}`);
  const count = page
    .getByRole("button", { name: "Review", exact: true })
    .locator(".note-count");
  await expect(count).toHaveText("1");
  await expect(count).toHaveAttribute("data-tone", "agent");

  // Under the agent's reply, the change it left opens Review, where it is a row of its own.
  await page
    .getByRole("complementary", { name: "Agent chat" })
    .getByRole("button", { name: "1 change to review", exact: true })
    .click();
  const changes = page.getByRole("list", { name: "Agent changes" });
  await expect(changes.getByRole("listitem")).toHaveCount(1);
  await expect(changes).toContainText("Fade the cards");
  await expect(
    page
      .getByRole("region", { name: "To review notes", exact: true })
      .locator(".review-group-head .mono"),
  ).toHaveText("1");
  await changes.getByRole("button", { name: "Accept", exact: true }).click();
  await expect(count).toHaveCount(0);

  // With nothing from the agent waiting, an unsent note is counted, in paper.
  AnnotationSchema.parse(
    await (
      await request.post(`${base}/annotations`, {
        data: { kind: "comment", body: "Tighten the end", time: 1 },
      })
    ).json(),
  );
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(count).toHaveText("1");
  await expect(count).toHaveAttribute("data-tone", "human");
});

test("a pass made for a note counts as the note while it is in play, and on its own once the note is withdrawn", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Note passes" },
      })
    ).json(),
  );
  const base = `/api/cutroom/projects/${project.id}`;
  const agent = (id: string, data: object) =>
    request.post(`${base}/review/${id}/agent`, { data });
  // The agent claims a note and edits for it, so the pass carries the note.
  const passFor = async (body: string, opacity: number) => {
    const note = ReviewItemSchema.parse(
      await (
        await request.post(`${base}/review`, { data: { body, time: 0 } })
      ).json(),
    );
    expect((await agent(note.id, { type: "claim" })).ok()).toBe(true);
    const { revision, timeline } = TimelineViewSchema.parse(
      await (await request.get(`${base}/timeline`)).json(),
    );
    const edited = await request.post(`${base}/commands`, {
      headers: { "x-cutroom-agent": "external" },
      data: {
        expectedRevision: revision,
        commands: [{ type: "setClip", clipId: timeline.clips[0]!.id, opacity }],
      },
    });
    expect(edited.ok(), await edited.text()).toBe(true);
    return note.id;
  };
  const count = page
    .getByRole("button", { name: "Review", exact: true })
    .locator(".note-count");
  const changes = page.getByRole("list", { name: "Agent changes" });

  // A finished note and its pass are one thing to review, not two.
  const done = await passFor("Fade the first card", 0.5);
  await agent(done, { type: "complete", note: "Faded it to 50%." });
  await page.goto(`/#project/${project.id}`);
  await expect(count).toHaveText("1");
  await expect(count).toHaveAttribute("data-tone", "agent");
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(changes).toHaveCount(0);

  // A withdrawn note leaves its pass waiting on its own: still counted, now as a row.
  const withdrawn = await passFor("Fade it further", 0.3);
  await agent(withdrawn, { type: "withdraw", reason: "Kept the first fade." });
  await page.reload();
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(count).toHaveText("2");
  await expect(count).toHaveAttribute("data-tone", "agent");
  await expect(changes.getByRole("listitem")).toHaveCount(1);
});

test("parent Review updates live on child composition agent edits and clears on Accept all", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Child review sync", duration: 6 },
      })
    ).json(),
  );
  const base = `/api/cutroom/projects/${project.id}`;
  await mkdir(join(project.path, "compositions"), { recursive: true });
  const sceneHtml = `<template>
  <div id="scene-root" data-composition-id="scene" data-width="1920" data-height="1080" data-duration="6" style="position:absolute;inset:0;background:#1b2a3a">
    <div id="scene-title" class="clip" style="position:absolute;left:160px;top:420px;font-size:120px;color:#fff" data-start="0" data-duration="6" data-track-index="0">Original scene</div>
  </div>
</template>
`;
  await writeFile(join(project.path, "compositions", "scene.html"), sceneHtml);
  const indexSource = SourceSchema.parse(
    await (await request.get(`${base}/source`)).json(),
  );
  const indexUpdated = await request.put(`${base}/source`, {
    data: {
      path: "index.html",
      expectedVersion: indexSource.version,
      content: indexSource.content.replace(
        /(<main[^>]*>)[\s\S]*<\/main>/,
        `$1
<div id="scene" class="clip" data-composition-id="scene" data-composition-src="compositions/scene.html" data-start="0" data-duration="6" data-track-index="0" data-width="1920" data-height="1080" data-label="Scene"></div>
</main>`,
      ),
    },
  });
  expect(indexUpdated.ok(), await indexUpdated.text()).toBe(true);

  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Review", exact: true }).click();
  const count = page
    .getByRole("button", { name: "Review", exact: true })
    .locator(".note-count");
  const changes = page.getByRole("list", { name: "Agent changes" });
  const acceptAll = page.getByRole("button", {
    name: "Accept all agent changes",
  });
  await expect(changes).toHaveCount(0);
  await expect(count).toHaveCount(0);
  const script = page.getByRole("button", { name: "Script", exact: true });
  const scriptTab = await script.boundingBox();

  // Agent edits the child composition while the parent stays open (no reload).
  const sceneSource = SourceSchema.parse(
    await (
      await request.get(`${base}/source?path=compositions%2Fscene.html`)
    ).json(),
  );
  const edited = await request.put(`${base}/source`, {
    headers: { "x-cutroom-agent": "external" },
    data: {
      path: "compositions/scene.html",
      expectedVersion: sceneSource.version,
      content: sceneSource.content.replace("Original scene", "Updated scene"),
    },
  });
  expect(edited.ok(), await edited.text()).toBe(true);

  await expect(count).toHaveText("1");
  // The count arrives without moving the tabs after it from under the pointer.
  expect(await script.boundingBox()).toEqual(scriptTab);
  await expect(changes).toContainText("Edited compositions/scene.html");
  await expect(acceptAll).toBeVisible();

  await acceptAll.click();
  await page.mouse.move(0, 0);
  await expect(changes).toHaveCount(0);
  await expect(count).toHaveCount(0);
});

test("Review holds the agent's rows while you read them and hands keyboard focus on after Accept", async ({
  page,
  request,
  baseURL,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Review hold" },
      })
    ).json(),
  );
  const base = `/api/cutroom/projects/${project.id}`;
  const client = new Client({ name: "review-hold", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
      requestInit: { headers: { origin: baseURL! } },
    }),
  );
  const pass = async (label: string, index: number) => {
    const { revision, timeline } = TimelineViewSchema.parse(
      await (await request.get(`${base}/timeline`)).json(),
    );
    const edited = await client.callTool({
      name: "timeline_edit",
      arguments: {
        projectId: project.id,
        expectedRevision: revision,
        label,
        commands: [
          index < timeline.clips.length
            ? {
                type: "setClip",
                clipId: timeline.clips[index]!.id,
                opacity: 0.5,
              }
            : {
                type: "insert",
                track: 0,
                at: Math.max(
                  ...timeline.clips.map((clip) => clip.start + clip.duration),
                ),
                clip: { kind: "title", text: label, duration: 30 },
              },
        ],
      },
    });
    expect(edited.isError, JSON.stringify(edited.content)).not.toBe(true);
  };
  try {
    await pass("Dim the first card", 0);
    await pass("Dim the second card", 1);
    await page.goto(`/#project/${project.id}`);
    await page.getByRole("button", { name: "Review", exact: true }).click();
    const changes = page.getByRole("list", { name: "Agent changes" });
    const rows = changes.getByRole("listitem");
    const acceptAll = page.getByRole("button", {
      name: "Accept all agent changes",
    });
    await expect(rows).toHaveCount(2);
    // A row that changed one clip shows it.
    await expect(
      rows.nth(0).getByRole("button", { name: /Dim the second card/ }),
    ).toBeVisible();

    // Changes landing under a resting pointer wait; nothing moves under it, and Accept all
    // can't take them unseen.
    const accept = rows
      .nth(1)
      .getByRole("button", { name: "Accept", exact: true });
    // Measured against the panel in one frame, as the panel may still be finishing its entrance.
    const offset = () =>
      accept.evaluate(
        (button) =>
          button.getBoundingClientRect().y -
          button.closest(".review-panel")!.getBoundingClientRect().y,
      );
    const before = await offset();
    const box = (await accept.boundingBox())!;
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    await page.mouse.move(point.x, point.y);
    await pass("Dim the third card", 2);
    await expect(
      page.getByRole("button", { name: "Show 1 new" }),
    ).toBeVisible();
    await pass("Add a title", 3);
    const shown = page.getByRole("button", { name: "Show 2 new" });
    await expect(shown).toBeVisible();
    await expect(acceptAll).toHaveAttribute("aria-disabled", "true");
    await expect(rows).toHaveCount(2);
    expect(await offset()).toBeCloseTo(before, 0);

    // Accept all does nothing while changes are held back.
    await acceptAll.click({ force: true });
    const settled = await accept.boundingBox();
    if (!settled) throw new Error("Accept all took the held changes");
    point.x = settled.x + settled.width / 2;
    point.y = settled.y + settled.height / 2;
    await page.mouse.move(point.x, point.y);

    // Accept leaves the row in place, so a second click lands on nothing.
    await page.mouse.click(point.x, point.y);
    await expect(rows.nth(1)).toContainText("Accepted");
    await page.mouse.click(point.x, point.y);
    await expect(
      rows.nth(0).getByRole("button", { name: "Accept", exact: true }),
    ).toBeVisible();

    // A double-click on Show shows the new rows and accepts nothing.
    await shown.dblclick();
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0)).toContainText("Add a title");
    await expect(
      rows.getByRole("button", { name: "Accept", exact: true }),
    ).toHaveCount(3);
    await expect(acceptAll).toHaveAttribute("aria-disabled", "false");

    // Keyboard Accept moves to the next change, then to the heading once none wait.
    await page.mouse.move(1, 1);
    await rows.nth(0).getByRole("button", { name: /^Undo/ }).focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(rows.nth(0)).toContainText("Accepted");
    await expect(
      rows.nth(1).getByRole("button", { name: "Accept", exact: true }),
    ).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(
      rows.nth(2).getByRole("button", { name: "Accept", exact: true }),
    ).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("heading", { name: /To review/ }),
    ).toBeFocused();
    await expect(
      rows.getByRole("button", { name: "Accept", exact: true }),
    ).toHaveCount(0);
  } finally {
    await client.close();
  }
});

test("Review keeps waiting changes and note times right while you move between timelines", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Review between timelines", duration: 6 },
      })
    ).json(),
  );
  const base = `/api/cutroom/projects/${project.id}`;
  const index = SourceSchema.parse(
    await (await request.get(`${base}/source`)).json(),
  );
  await writeFile(join(project.path, "second.html"), index.content);
  for (const [compositionPath, body] of [
    ["index.html", "Trim the opening"],
    ["second.html", "Hold the ending"],
  ]) {
    const noted = await request.post(`${base}/review`, {
      data: { compositionPath, body, time: 2.5 },
    });
    expect(noted.ok(), await noted.text()).toBe(true);
  }
  const { revision, timeline } = TimelineViewSchema.parse(
    await (await request.get(`${base}/timeline`)).json(),
  );
  const edited = await request.post(`${base}/commands`, {
    headers: { "x-cutroom-agent": "external" },
    data: {
      expectedRevision: revision,
      label: "Dim the first card",
      commands: [
        { type: "setClip", clipId: timeline.clips[0]!.id, opacity: 0.5 },
      ],
    },
  });
  expect(edited.ok(), await edited.text()).toBe(true);

  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Review", exact: true }).click();
  const change = page
    .getByRole("list", { name: "Agent changes" })
    .getByRole("listitem");
  const accept = change.getByRole("button", { name: "Accept", exact: true });
  await expect(accept).toBeVisible();
  const time = (body: string) =>
    page
      .locator(".review-row")
      .filter({ hasText: body })
      .getByRole("button", { name: /^00:/ });
  const second = page
    .getByRole("navigation", { name: "Composition" })
    .filter({ hasText: "second" });
  await time("Hold the ending").click();
  await expect(second).toBeVisible();
  await expect(change.getByText("Resolved")).toHaveCount(0);
  await time("Trim the opening").click();
  await expect(second).toHaveCount(0);
  await expect(accept).toBeVisible();

  // A new frame rate shows on notes for the open timeline and for the others.
  await expect(time("Trim the opening")).toHaveText("00:00:02:15");
  for (const [path, body] of [
    ["index.html", "Trim the opening"],
    ["second.html", "Hold the ending"],
  ] as const) {
    const file = join(project.path, path);
    const html = await readFile(file, "utf8");
    await writeFile(file, html.replace('data-fps="30"', 'data-fps="24"'));
    await expect(time(body)).toHaveText("00:00:02:12");
  }
});

test("Review's Undo sends one undo until its row leaves review, and works again after a failed one", async ({
  page,
  request,
  baseURL,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Review undo once" },
      })
    ).json(),
  );
  const base = `/api/cutroom/projects/${project.id}`;
  const client = new Client({ name: "review-undo", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
      requestInit: { headers: { origin: baseURL! } },
    }),
  );
  const addTitle = async (label: string) => {
    const { revision, timeline } = TimelineViewSchema.parse(
      await (await request.get(`${base}/timeline`)).json(),
    );
    const edited = await client.callTool({
      name: "timeline_edit",
      arguments: {
        projectId: project.id,
        expectedRevision: revision,
        label,
        commands: [
          {
            type: "insert",
            track: 0,
            at: Math.max(
              0,
              ...timeline.clips.map((clip) => clip.start + clip.duration),
            ),
            clip: { kind: "title", text: label, duration: 30 },
          },
        ],
      },
    });
    expect(edited.isError, JSON.stringify(edited.content)).not.toBe(true);
  };
  try {
    await addTitle("First title");
    await addTitle("Second title");
    await page.goto(`/#project/${project.id}`);
    await page.getByRole("button", { name: "Review", exact: true }).click();
    const rows = page
      .getByRole("list", { name: "Agent changes" })
      .getByRole("listitem");
    await expect(rows).toHaveCount(2);
    const undo = rows.nth(0).getByRole("button", { name: /^Undo/ });
    const undos: string[] = [];
    page.on("request", (sent) => {
      if (sent.method() === "POST" && sent.url().endsWith("/history/undo"))
        undos.push(sent.url());
    });

    // A request that never answers leaves the row as it was, ready for another try.
    await page.route("**/history/undo", (route) => route.abort(), {
      times: 1,
    });
    await undo.click();
    await expect.poll(() => undos.length).toBe(1);
    await expect(rows.nth(0)).toContainText("Second title");

    // A double-click lands one Undo. Clicks while the list catches up do nothing.
    let refresh = () => {};
    const refreshed = new Promise<void>((resolve) => (refresh = resolve));
    await page.route(`**${base}/timeline/changes**`, async (route) => {
      await refreshed;
      await route.continue();
    });
    const answered = page.waitForResponse(
      (response) => response.url().endsWith("/history/undo") && response.ok(),
    );
    await undo.dblclick();
    await answered;
    await undo.click({ force: true });
    refresh();
    await expect(rows.nth(0)).toContainText("Undone");
    expect(undos).toHaveLength(2);
    await expect(
      page.getByText("The selected history action is no longer available."),
    ).toHaveCount(0);
    await expect(
      rows.nth(1).getByRole("button", { name: "Accept", exact: true }),
    ).toBeVisible();

    // Redone while the rows are held, the change comes back with an Undo that works again.
    await page.keyboard.press("Control+Shift+Z");
    await expect(rows.nth(0)).toContainText("Accept");
    await undo.click();
    await expect(rows.nth(0)).toContainText("Undone");
    expect(undos).toHaveLength(3);
  } finally {
    await client.close();
  }
});
