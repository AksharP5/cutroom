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
import { waitForPreview } from "./preview-ready";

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
  const openReview = async () => {
    await page.getByRole("button", { name: "Review", exact: true }).click();
    await page
      .getByRole("button", { name: "Agent edits", exact: true })
      .click();
  };
  const changes = page.getByRole("list", { name: "Agent changes" });
  const clearAll = page.getByRole("button", { name: "Clear all marks" });
  await openReview();
  await expect(changes).toContainText("Edited index.html composition");
  await expect(clearAll).toBeVisible();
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
  await expect(clearAll).toBeVisible();
  await clearAll.click();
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

test("a late review note lookup keeps a newer keyboard seek", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Shorter cut", duration: 6, fps: { num: 30, den: 1 } },
      })
    ).json(),
  );
  const base = `/api/cutroom/projects/${project.id}`;
  const added = await request.post(base + "/review", {
    data: { body: "Check the old ending", time: 9 },
  });
  expect(added.ok()).toBe(true);
  await page.goto("/#project/" + project.id);
  await waitForPreview(page);
  await page.getByRole("button", { name: "Review", exact: true }).click();
  const clock = page.getByRole("button", { name: /^Current time/ });
  await expect(page.locator(".note-seek")).toBeVisible();
  const held = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  await page.route(
    (url) => url.pathname === base + "/timeline",
    async (route) => {
      entered.resolve();
      await held.promise;
      await route.continue();
    },
    { times: 1 },
  );
  const read = page.waitForResponse(
    (response) => new URL(response.url()).pathname === base + "/timeline",
  );
  try {
    await page.locator(".note-seek").click();
    await entered.promise;
    await page.keyboard.press("ArrowRight");
    await expect(clock).toHaveText("00:00:00:01");
  } finally {
    held.resolve();
  }
  await (await read).finished();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await expect(clock).toHaveText("00:00:00:01");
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
  await expect(page.locator(".review-panel").getByRole("heading")).toHaveText([
    "To review 1",
    "Queued 2",
    "New 1",
    "Withdrawn 1",
  ]);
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

test("review replies survive another note saving and a changed result", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Parallel review" },
      })
    ).json(),
  );
  const base = `/api/cutroom/projects/${project.id}/review`;
  const add = async (body: string) =>
    ReviewItemSchema.parse(
      await (await request.post(base, { data: { body } })).json(),
    ).id;
  const voice = await add("Dialogue");
  const title = await add("Opening title");
  const agent = (id: string, data: object) =>
    request.post(`${base}/${id}/agent`, { data });
  await agent(voice, { type: "block", question: "Which microphone?" });
  await agent(title, { type: "complete", note: "Moved up six pixels." });
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Review", exact: true }).click();
  const review = page.getByRole("region", {
    name: "Review notes",
    exact: true,
  });
  const reply = review.getByLabel("Answer the agent");
  const draft = review.getByLabel("What still needs to change?");
  const reject = review.getByRole("button", { name: "Reject", exact: true });
  await review.getByRole("button", { name: "Answer", exact: true }).click();
  await reply.fill("Use the lavalier.");
  await reject.click();
  await draft.fill("A little higher.");
  await reject.click();
  await expect(draft).toHaveValue("A little higher.");
  await expect(reply).toHaveValue("Use the lavalier.");

  const saving = Promise.withResolvers<void>();
  await page.route(`**${base}/${voice}/human`, async (route) => {
    await saving.promise;
    await route.continue();
  });
  const submit = review.getByRole("button", { name: "Reply", exact: true });
  try {
    await submit.click();
    await expect(submit).toBeDisabled();
    await draft.fill("Raise it ten pixels.");
  } finally {
    saving.resolve();
  }
  await expect(review.getByText("You added: Use the lavalier.")).toBeVisible();
  await expect(draft).toHaveValue("Raise it ten pixels.");

  await agent(title, { type: "reject", note: "Try the other style." });
  await agent(title, { type: "complete", note: "Changed the font." });
  await expect(review.getByText("Changed the font.")).toBeVisible();
  const sendBack = review.getByRole("button", { name: "Send back" });
  await expect(sendBack).toBeDisabled();
  await reject.click();
  await expect(draft).toHaveValue("Raise it ten pixels.");
  await sendBack.click();
  await expect(
    review.getByText("You added: Raise it ten pixels."),
  ).toBeVisible();

  await agent(voice, { type: "block", question: "Which track?" });
  await review.getByRole("button", { name: "Answer", exact: true }).click();
  await expect(reply).toBeFocused();
  await agent(voice, { type: "reply", note: "Audio 2" });
  await expect(review.getByText("Audio 2", { exact: false })).toBeVisible();
  await expect(reply).toHaveCount(0);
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

test("owner queue order and withdrawal survive reload, and accepting a note clears its edit marks", async ({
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
  const marks = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${base}/timeline`)).json(),
    ).agentChanges ?? [];
  expect(await marks()).toContain("headline");
  await expect(page.locator(".tl-pin.review")).toBeVisible();
  await expect(page.locator("[data-agent-span]")).toHaveCount(0);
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
  await expect.poll(marks).not.toContain("headline");
});

test("applied agent edits need no review and the badge counts only notes", async ({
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
  const chat = page.getByRole("complementary", { name: "Agent chat" });
  await expect(chat.getByText(/Applied the note\./)).toBeVisible();
  const marks = page.locator("[data-agent-span], .programme-agent");
  await expect(marks).toHaveCount(0);
  await expect(
    chat.getByRole("button", { name: /changes? to review/ }),
  ).toHaveCount(0);
  // If the edit list is unavailable the panel must not claim there's nothing to review.
  let unavailable = true;
  await page.route(`**${base}/timeline/changes**`, async (route) => {
    if (unavailable && route.request().postDataJSON().view === "review") {
      await route.fulfill({
        status: 503,
        json: { error: "Project drive unavailable." },
      });
      return;
    }
    await route.continue();
  });
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText(
    "Project drive unavailable.",
  );
  await expect(page.getByText("Nothing to review")).toHaveCount(0);
  unavailable = false;
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  const edits = page.getByRole("button", { name: "Agent edits", exact: true });
  await expect(edits).toHaveAttribute("aria-expanded", "false");
  await expect(edits).toHaveAccessibleDescription("1 marked edit");
  await expect(page.getByText("Nothing to review")).toHaveCount(0);
  await expect(marks).toHaveCount(0);
  await expect(count).toHaveCount(0);
  const panel = page.getByRole("region", { name: "Review notes", exact: true });
  await expect(panel.getByRole("listitem")).toHaveCount(0);
  await edits.click();
  await expect(page.locator("[data-agent-span]").first()).toBeVisible();
  await expect(page.locator(".programme-agent").first()).toBeVisible();
  await expect(panel.getByRole("listitem")).toContainText("Fade the cards");
  await expect(panel.getByRole("button", { name: /^Accept/ })).toHaveCount(0);
  await expect(panel.getByRole("button", { name: /^Undo/ })).toBeVisible();

  await page.getByRole("button", { name: "Script", exact: true }).click();
  await expect(marks).toHaveCount(0);
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(page.locator("[data-agent-span]").first()).toBeVisible();
  await edits.click();
  await expect(marks).toHaveCount(0);

  // The marks are still there when a new note arrives.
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

test("withdrawing a note never turns its edits into new review tasks", async ({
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

  // The finished note is the only one that still needs a decision.
  const withdrawn = await passFor("Fade it further", 0.3);
  await agent(withdrawn, { type: "withdraw", reason: "Kept the first fade." });
  await page.reload();
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(count).toHaveText("1");
  await expect(count).toHaveAttribute("data-tone", "agent");
  await page.getByRole("button", { name: "Agent edits", exact: true }).click();
  await expect(changes.getByRole("listitem")).toHaveCount(1);
});

test("child composition edits appear in Agent edits without adding a badge", async ({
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
  const clearAll = page.getByRole("button", {
    name: "Clear all marks",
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

  await page.getByRole("button", { name: "Agent edits", exact: true }).click();
  await expect(count).toHaveCount(0);
  expect(await script.boundingBox()).toEqual(scriptTab);
  await expect(changes).toContainText("Edited compositions/scene.html");
  await expect(clearAll).toBeVisible();

  await clearAll.click();
  await page.mouse.move(0, 0);
  await expect(changes).toHaveCount(0);
  await expect(count).toHaveCount(0);
});

test("Review holds the agent's rows while you read them and hands keyboard focus on after clearing a mark", async ({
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
    await page
      .getByRole("button", { name: "Agent edits", exact: true })
      .click();
    const changes = page.getByRole("list", { name: "Agent changes" });
    const rows = changes.getByRole("listitem");
    const clearAll = page.getByRole("button", {
      name: "Clear all marks",
    });
    await expect(rows).toHaveCount(2);
    // A row that changed one clip shows it.
    await expect(
      rows.nth(0).getByRole("button", { name: /Dim the second card/ }),
    ).toBeVisible();

    // Changes landing under a resting pointer wait; nothing moves under it, and Clear all
    // can't take them unseen.
    const clearMark = rows
      .nth(1)
      .getByRole("button", { name: "Clear mark", exact: true });
    // Measured against the panel in one frame, as the panel may still be finishing its entrance.
    const offset = () =>
      clearMark.evaluate(
        (button) =>
          button.getBoundingClientRect().y -
          button.closest(".review-panel")!.getBoundingClientRect().y,
      );
    const before = await offset();
    const box = (await clearMark.boundingBox())!;
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    await page.mouse.move(point.x, point.y);
    await pass("Dim the third card", 2);
    await expect(
      page.getByRole("button", { name: "Show 1 new" }),
    ).toBeVisible();
    await pass("Add a title", 3);
    const shown = page.getByRole("button", { name: "Show 2 new" });
    await expect(shown).toBeVisible();
    await expect(clearAll).toHaveAttribute("aria-disabled", "true");
    await expect(rows).toHaveCount(2);
    expect(await offset()).toBeCloseTo(before, 0);

    // Clear all does nothing while changes are held back.
    await clearAll.click({ force: true });
    const settled = await clearMark.boundingBox();
    if (!settled) throw new Error("Clear all took the held changes");
    point.x = settled.x + settled.width / 2;
    point.y = settled.y + settled.height / 2;
    await page.mouse.move(point.x, point.y);

    // Clearing a mark leaves the row in place, so a second click lands on nothing.
    await page.mouse.click(point.x, point.y);
    await expect(rows.nth(1)).toContainText("Cleared");
    await page.mouse.click(point.x, point.y);
    await expect(
      rows.nth(0).getByRole("button", { name: "Clear mark", exact: true }),
    ).toBeVisible();

    // A double-click on Show shows the new rows and clears nothing.
    await shown.dblclick();
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0)).toContainText("Add a title");
    await expect(
      rows.getByRole("button", { name: "Clear mark", exact: true }),
    ).toHaveCount(3);
    await expect(clearAll).toHaveAttribute("aria-disabled", "false");

    // Keyboard focus moves to the next mark and then back to the disclosure.
    await page.mouse.move(1, 1);
    await rows.nth(0).getByRole("button", { name: /^Undo/ }).focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(rows.nth(0)).toContainText("Cleared");
    await expect(
      rows.nth(1).getByRole("button", { name: "Clear mark", exact: true }),
    ).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(
      rows.nth(2).getByRole("button", { name: "Clear mark", exact: true }),
    ).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("button", { name: "Agent edits", exact: true }),
    ).toBeFocused();
    await expect(
      rows.getByRole("button", { name: "Clear mark", exact: true }),
    ).toHaveCount(0);
  } finally {
    await client.close();
  }
});

test("Review keeps agent edits and note times right while you move between timelines", async ({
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
  await page.getByRole("button", { name: "Agent edits", exact: true }).click();
  const change = page
    .getByRole("list", { name: "Agent changes" })
    .getByRole("listitem");
  const clearMark = change.getByRole("button", {
    name: "Clear mark",
    exact: true,
  });
  await expect(clearMark).toBeVisible();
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
  await expect(clearMark).toBeVisible();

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
    await page
      .getByRole("button", { name: "Agent edits", exact: true })
      .click();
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
      rows.nth(1).getByRole("button", { name: "Clear mark", exact: true }),
    ).toBeVisible();

    // Redone while the rows are held, the change comes back with an Undo that works again.
    await page.keyboard.press("Control+Shift+Z");
    await expect(rows.nth(0)).toContainText("Clear mark");
    await undo.click();
    await expect(rows.nth(0)).toContainText("Undone");
    expect(undos).toHaveLength(3);
  } finally {
    await client.close();
  }
});
