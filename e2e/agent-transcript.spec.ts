import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, test } from "./fixtures";
import type { APIRequestContext, Page } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import type { AgentRequest } from "../src/shared/agent";
import { agentTurn, playSession } from "./agent-turn";

async function createProject(request: APIRequestContext, name: string) {
  return ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", { data: { name } })
    ).json(),
  );
}

const rows = (page: Page) => page.locator(".chat-step");
/** A row's one line: its verb, what it acted on, and whether it failed. */
const line = (page: Page, index: number) =>
  rows(page).nth(index).locator("summary");

test("a wide shot list keeps each timecode on one line and scrolls inside the thread", async ({
  page,
  request,
}) => {
  const project = await createProject(request, "Shot list");
  const turn = agentTurn(project.id);
  const text =
    "| Source in | Source out | Timeline in | Timeline out | Camera |\n" +
    "|---|---|---|---|---|\n" +
    "| 00:02:10:04 | 00:02:17:02 | 00:17:02:01 | 00:17:09:17 | Wide |";
  await page.addInitScript(() => {
    if (window === window.top) localStorage.setItem("cutroom.leftWidth", "300");
  });
  await playSession(page, [
    turn.session([turn.ask, { ...turn.reply, text }], "idle"),
  ]);
  await page.goto(`/#project/${project.id}`);
  const chat = page.locator(".chat-messages");
  const table = chat.getByRole("table");
  const clocks = table.locator(".chat-timecode > span");
  await expect(clocks).toHaveCount(4);
  await page.evaluate(() => document.fonts.ready);
  const wrapped = await clocks.evaluateAll((items) =>
    items
      .filter(
        (item) =>
          item.getBoundingClientRect().height >
          parseFloat(getComputedStyle(item).lineHeight),
      )
      .map((item) => item.textContent),
  );
  expect(wrapped).toEqual([]);
  expect(await chat.evaluate((box) => box.scrollWidth - box.clientWidth)).toBe(
    0,
  );
  await table.evaluate((box) => (box.scrollLeft = box.scrollWidth));
  await expect(table.getByRole("cell", { name: "Wide" })).toBeInViewport({
    ratio: 0.95,
  });
});

test("returning from Script follows new replies unless I scrolled up to read", async ({
  page,
  request,
}) => {
  const project = await createProject(request, "Follow chat");
  const turn = agentTurn(project.id);
  const messages = Array.from({ length: 16 }, (_, index) => [
    { ...turn.ask, id: `ask${index}`, text: `Check scene ${index + 1}.` },
    { ...turn.reply, id: `reply${index}` },
  ]).flat();
  const correction = {
    ...messages[1]!,
    text: "Scene 1 now holds for six seconds.",
  };
  const stream = await playSession(page, [
    turn.session(messages.slice(0, 16), "idle"),
    turn.session(messages, "idle"),
    turn.session(
      [...messages.with(1, correction), turn.ask, turn.reply],
      "idle",
    ),
  ]);
  await page.goto(`/#project/${project.id}`);
  const chat = page.locator(".chat-messages");
  const first = chat.getByText("Check scene 1.", { exact: true });
  await expect(chat.getByText("Check scene 8.")).toBeInViewport();
  await page.getByRole("button", { name: "Script", exact: true }).click();
  await expect(chat).toBeHidden();
  await stream.advance();
  const latest = chat.getByText("Check scene 16.");
  await expect(latest).toBeAttached();
  await page.getByRole("button", { name: "Agent", exact: true }).click();
  await expect(latest).toBeInViewport();

  await first.scrollIntoViewIfNeeded();
  await expect(first).toBeInViewport();
  await stream.advance();
  await expect(chat.getByText(turn.ask.text)).toBeAttached();
  await expect(chat.getByText(correction.text)).toBeInViewport();
  await expect(first).toBeInViewport();
});

test("Enter and Space toggle a tool reached by Tab without playing the timeline", async ({
  page,
  request,
}) => {
  const project = await createProject(request, "Tool output");
  const turn = agentTurn(project.id);
  await playSession(page, [
    turn.session([turn.ask, turn.failed, turn.reply], "idle"),
  ]);
  await page.goto(`/#project/${project.id}`);
  const play = page.getByRole("button", { name: "Play", exact: true });
  const tool = line(page, 0);
  const output = rows(page).first().locator("pre");
  await expect(page.locator(".tl-ruler")).toBeVisible();
  await tool.focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(tool).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(output).toBeVisible();
  await page.keyboard.press("Space");
  await expect(output).toBeHidden();
  await expect(tool).toBeFocused();
  await expect(play).toHaveAttribute("aria-pressed", "false");

  await page.keyboard.press("Control+4");
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-pressed", "false");
  await tool.click();
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-pressed", "true");
  await expect(output).toBeVisible();
});

test("a crashed agent is one sentence, with its own output in a closed row", async ({
  page,
  request,
}) => {
  const project = await createProject(request, "Codex crash");
  const turn = agentTurn(project.id);
  const text = "Codex stopped unexpectedly. Try again.";
  const detail = "ERROR codex_core: stream disconnected\n".repeat(200);
  await playSession(page, [
    turn.session(
      [turn.ask, { ...turn.reply, id: "crash", role: "system", text, detail }],
      "error",
    ),
  ]);
  await page.route("**/capabilities?provider=codex**", (route) =>
    route.fulfill({
      json: {
        provider: "codex",
        available: false,
        skills: [],
        models: [],
        error: text,
        detail,
      },
    }),
  );
  await page.goto(`/#project/${project.id}`);
  const chat = page.getByRole("complementary", { name: "Agent chat" });
  const message = chat.locator(".message-system");
  await expect(message.getByText(text)).toBeVisible();
  const output = message.locator("pre");
  await expect(output).toBeHidden();
  await message.getByText("Details").click();
  await expect(output).toBeVisible();
  await expect(output).toContainText("stream disconnected");
  expect((await output.boundingBox())?.height).toBeLessThanOrEqual(220);

  await chat.getByRole("button", { name: /^Model: / }).click();
  const menu = page.getByRole("dialog", { name: "Model and effort" });
  await expect(menu.getByText(text)).toBeVisible();
  await expect(menu.locator("pre")).toBeHidden();
  await menu.locator("summary").focus();
  await page.keyboard.press("Enter");
  await expect(menu.locator("pre")).toBeVisible();
  await page.keyboard.press("Space");
  await expect(menu.locator("pre")).toBeHidden();
});

test("the chat composer queues a follow-up during work and lets you resume it after Stop", async ({
  page,
  request,
}, info) => {
  const project = await createProject(request, "Follow-up queue");
  const turn = agentTurn(project.id);
  const running = turn.session([turn.ask, turn.plan], "running");
  const text = "Keep the shorter intro too.";
  const queued = {
    ...running,
    queuedTurns: [{ id: "next", turn: { text, skills: [], attachments: [] } }],
  };
  const paused = { ...queued, status: "idle" as const };
  const resumed = {
    ...queued,
    runningFollowUpId: "next",
    messages: [...running.messages, { ...turn.ask, id: "next-user", text }],
  };
  const stream = await playSession(page, [running, queued, paused, resumed]);
  const sessionPath = `**/api/cutroom/agents/sessions/${running.id}`;
  await page.route(`${sessionPath}/follow-ups`, async (route) => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toMatchObject({ text });
    expect(route.request().headers().prefer).toBe("return=minimal");
    await route.fulfill({ status: 202, json: { id: queued.id } });
  });
  await page.route(`${sessionPath}/interrupt`, (route) =>
    route.fulfill({ json: paused }),
  );
  const acceptResume = Promise.withResolvers<void>();
  await page.route(`${sessionPath}/follow-ups/resume`, async (route) => {
    await acceptResume.promise;
    await route.fulfill({ status: 202, json: resumed });
  });
  await page.goto(`/#project/${project.id}`);
  const chat = page.getByRole("complementary", { name: "Agent chat" });
  const composer = chat.getByRole("textbox", { name: "Message your agent" });
  const stop = chat.getByRole("button", { name: "Stop agent" });
  const queue = chat.getByRole("region", { name: "Queued follow-ups" });
  await expect(stop).toBeVisible();
  await expect(
    chat.getByRole("button", { name: /^Model: Claude Code/ }),
  ).toBeDisabled();
  await expect(chat.getByRole("button", { name: /^Chats,/ })).toBeEnabled();
  const status = chat.getByRole("status").filter({ hasText: "Working" });
  await expect(status).toBeVisible();
  const transcriptBox = await chat.locator(".chat-messages").boundingBox();
  expect((await status.boundingBox())?.y).toBeGreaterThan(
    (transcriptBox?.y ?? 0) + (transcriptBox?.height ?? 0),
  );
  await composer.fill(text);
  const queueButton = chat.getByRole("button", { name: "Queue follow-up" });
  await expect(queueButton).toBeEnabled();
  await composer.press("Tab"); // Attach a file
  for (const name of ["Draw", "Comment"]) {
    await page.keyboard.press("Tab");
    await expect(chat.getByRole("button", { name, exact: true })).toBeFocused();
  }
  await page.keyboard.press("Tab");
  await expect(stop).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(queueButton).toBeFocused();
  await queueButton.click();
  await expect(composer).toHaveValue("");
  await stream.advance();
  await expect(queue).toContainText(text);
  await chat.screenshot({ path: info.outputPath("chat-follow-up-queued.png") });
  await stop.click();
  await stream.advance();
  const resume = queue.getByRole("button", { name: "Resume queue" });
  await expect(resume).toBeEnabled();
  try {
    await resume.click();
    await expect(chat.getByText("Resuming", { exact: true })).toBeVisible();
    await expect(stop).toHaveCount(0);
  } finally {
    acceptResume.resolve();
  }
  await stream.advance();
  await expect(stop).toBeVisible();
  await expect(queue).toHaveCount(0);
  await expect(chat.getByText(text)).toBeVisible();
});

test("a correction to a long shot list keeps focus on the code below it", async ({
  page,
  request,
}) => {
  const project = await createProject(request, "Shot list");
  const turn = agentTurn(project.id);
  const rows = "| 00:00:02:12 | Hold the opening shot. |\n".repeat(32);
  const report =
    "| Start | Note |\n|---|---|\n" +
    rows +
    "\nKeep the cuts above.\n\n```text\nLeave room tone";
  const corrected =
    report.replace("Hold the opening shot.", "Recheck the outside camera.") +
    " after the cut.\n```";
  const stream = await playSession(page, [
    turn.session(
      [turn.ask, { ...turn.reply, status: "streaming", text: report }],
      "running",
    ),
    turn.session([turn.ask, { ...turn.reply, text: corrected }], "idle"),
  ]);
  await page.goto(`/#project/${project.id}`);
  const chat = page.getByRole("complementary", { name: "Agent chat" });
  const copy = chat.getByRole("button", { name: "Copy code" });
  await copy.focus();
  await expect(copy).toBeFocused();
  await stream.advance();
  await expect(chat.getByText("Recheck the outside camera.")).toBeAttached();
  await expect(chat.locator("pre code")).toHaveText(
    "Leave room tone after the cut.",
  );
  await expect(copy).toBeFocused();
});

test("a finished reply shows the turn time and its code can be copied with the keyboard", async ({
  page,
  request,
}) => {
  const project = await createProject(request, "Code in chat");
  const turn = agentTurn(project.id);
  const code = "const duration = 0.3;\n";
  const reply = {
    ...turn.reply,
    text: "```js\n" + code + "```",
    createdAt: new Date(Date.parse(turn.ask.createdAt) + 5_000).toISOString(),
    completedAt: new Date(
      Date.parse(turn.ask.createdAt) + 72_000,
    ).toISOString(),
  };
  const stream = await playSession(page, [
    turn.session([turn.ask, { ...reply, status: "streaming" }], "running"),
    turn.session([turn.ask, reply], "idle"),
  ]);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto(`/#project/${project.id}`);
  const chat = page.getByRole("complementary", { name: "Agent chat" });
  const copy = chat.getByRole("button", { name: "Copy code" });
  await expect(copy).toBeAttached();
  await expect(chat.getByText("Worked for 1m 12s")).toHaveCount(0);
  await stream.advance();
  await expect(chat.getByText("Worked for 1m 12s")).toBeVisible();
  await chat.getByRole("button", { name: "New chat" }).press("Tab");
  await expect(copy).toBeFocused();
  await copy.press("Enter");
  await expect(chat.getByRole("button", { name: "Copied code" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(code);
});

/** Where the summary line sits in the transcript, whatever the panel's entrance transform is doing. */
const place = (page: Page) =>
  page.locator(".chat-steps").evaluate((element) => {
    const transcript = element.closest(".chat-messages");
    if (!transcript) return null;
    const line = element.getBoundingClientRect();
    return {
      top: Math.round(
        line.top -
          transcript.getBoundingClientRect().top +
          transcript.scrollTop,
      ),
      height: Math.round(line.height),
    };
  });

test("a formed group keeps its focused disclosure while running and moves focus to the first failed row if every call finishes failed", async ({
  page,
  request,
}) => {
  const project = await createProject(request, "Group failure focus");
  const turn = agentTurn(project.id);
  const first = { ...turn.steps[3]!, status: "streaming" as const };
  const second = { ...turn.steps[4]!, status: "streaming" as const };
  const failed = {
    ...second,
    status: "failed" as const,
    text: "Could not read the file",
  };
  const session = await playSession(page, [
    turn.session([turn.ask, turn.plan, first, second], "running"),
    turn.session([turn.ask, turn.plan, first, failed], "running"),
    turn.session(
      [
        turn.ask,
        turn.plan,
        { ...first, status: "failed", text: "File missing" },
        failed,
      ],
      "idle",
    ),
  ]);
  await page.goto(`/#project/${project.id}`);
  const group = page.getByRole("group", { name: "Agent steps" });
  const summary = group.getByRole("button");
  await expect(summary).toHaveText("Reading 2 files");
  await summary.evaluate((element) =>
    element.setAttribute("data-probe", "same-disclosure"),
  );
  await summary.focus();
  await page.keyboard.press("Enter");
  await session.advance();
  await expect(summary).toHaveText("Reading 1 file");
  await expect(summary).toBeFocused();
  await expect(summary).toHaveAttribute("aria-expanded", "true");
  await expect(summary).toHaveAttribute("data-probe", "same-disclosure");
  await expect(rows(page)).toHaveCount(2);
  await session.advance();
  // Once finished with every step already visible as a failure, the no-op button becomes plain text
  // and focus moves cleanly to the first failed row instead of dropping to body.
  await expect(summary).toHaveCount(0);
  await expect(group.locator(".chat-steps")).toHaveText("2 steps");
  await expect(rows(page)).toHaveCount(2);
  await expect(rows(page).first().locator("summary")).toBeFocused();
});

test("a live all-failed group finishing does not steal focus from the composer", async ({
  page,
  request,
}) => {
  const project = await createProject(request, "Group failure composer focus");
  const turn = agentTurn(project.id);
  const first = { ...turn.steps[3]!, status: "streaming" as const };
  const second = { ...turn.steps[4]!, status: "streaming" as const };
  const failed = {
    ...second,
    status: "failed" as const,
    text: "Could not read the file",
  };
  const session = await playSession(page, [
    turn.session([turn.ask, turn.plan, first, second], "running"),
    turn.session([turn.ask, turn.plan, first, failed], "running"),
    turn.session(
      [
        turn.ask,
        turn.plan,
        { ...first, status: "failed", text: "File missing" },
        failed,
      ],
      "idle",
    ),
  ]);
  await page.goto(`/#project/${project.id}`);
  const group = page.getByRole("group", { name: "Agent steps" });
  const summary = group.getByRole("button");
  await expect(summary).toHaveText("Reading 2 files");
  await summary.focus();
  await page.keyboard.press("Enter");
  await session.advance();
  await expect(summary).toHaveText("Reading 1 file");
  const composer = page.getByRole("textbox", { name: "Message your agent" });
  await composer.focus();
  await page.keyboard.type("keep typing");
  await session.advance();
  await expect(summary).toHaveCount(0);
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue("keep typing");
});

test("a turn's tool calls fold into one step group that counts in place, with failures and edits kept in view", async ({
  page,
  request,
}) => {
  const project = await createProject(request, "Step groups");
  const turn = agentTurn(project.id);
  const until = (count: number, running?: number) =>
    turn.session(
      [
        turn.ask,
        turn.plan,
        ...turn.steps
          .slice(0, count)
          .map((step, index) =>
            index === running
              ? { ...step, status: "streaming" as const }
              : step,
          ),
      ],
      "running",
    );
  const session = await playSession(page, [
    // Reading the third file.
    until(6, 5),
    // The failed command is back and the timeline edit is running.
    until(13, 12),
    turn.session([turn.ask, turn.plan, ...turn.steps, turn.reply], "idle"),
  ]);
  await page.goto(`/#project/${project.id}`);

  const group = page.getByRole("group", { name: "Agent steps" });
  const summary = group.getByRole("button");
  await expect(summary).toHaveText(
    "Reading 3 files, checked the project, 1 more",
  );
  await expect(summary).toHaveAttribute("aria-expanded", "false");
  // Nothing went wrong and nothing changed yet, so the summary is the whole group.
  await expect(rows(page)).toHaveCount(0);
  const before = await place(page);
  await summary.evaluate((element) => element.setAttribute("data-probe", ""));

  await session.advance();
  await expect(summary).toHaveText("Read 6 files, ran 2 commands, 3 more");
  // The same line updated: it did not move, resize, or get replaced.
  expect(await place(page)).toEqual(before);
  await expect(summary).toHaveAttribute("data-probe", "");
  await expect(rows(page)).toHaveCount(2);
  await expect(line(page, 0)).toHaveText(
    "Ran npx --no-install hyperframes validate Failed",
  );
  await expect(rows(page).nth(0).locator(".chat-tool-reason")).toHaveText(
    /^npm error npx canceled due to missing packages/,
  );
  await expect(line(page, 1)).toHaveText("Editing Lower third");

  await session.advance();
  await expect(summary).toHaveText(`${turn.steps.length} steps`);
  expect(await place(page)).toEqual(before);
  // Once finished, edits fold into the quiet line while failures stay in view.
  await expect(rows(page)).toHaveCount(1);
  await expect(line(page, 0)).toHaveText(
    "Ran npx --no-install hyperframes validate Failed",
  );
  await expect(
    page.getByText("Applied the note. The lower third slides in twice as fast"),
  ).toBeVisible();
  // One group for the whole segment, between the plan and the reply.
  await expect(page.getByRole("group", { name: "Agent steps" })).toHaveCount(1);

  // The keyboard opens the raw rows, in the order they ran, and closes them again.
  await summary.focus();
  await page.keyboard.press("Enter");
  await expect(summary).toHaveAttribute("aria-expanded", "true");
  await expect(rows(page)).toHaveCount(turn.steps.length);
  await expect(line(page, 1)).toHaveText(
    "Started “Speed up the lower third's slide-in and hold it…”",
  );
  await expect(line(page, 3)).toHaveText("Read index.html");
  await expect(line(page, 12)).toHaveText("Edited Lower third");
  // A row still opens to its full output.
  await line(page, 10).click();
  await expect(rows(page).nth(10).locator("pre")).toContainText(
    "A complete log of this run can be found in",
  );
  await summary.focus();
  await page.keyboard.press("Enter");
  await expect(summary).toHaveAttribute("aria-expanded", "false");
  await expect(rows(page)).toHaveCount(1);
});

test("a finished turn folds its steps into one quiet worked line that expands on click", async ({
  page,
  request,
}) => {
  const project = await createProject(request, "Folded worked line");
  const turn = agentTurn(project.id);
  const doneAt = new Date(
    Date.parse(turn.ask.createdAt) + 41_000,
  ).toISOString();
  const fiveSteps = [
    turn.steps[2]!,
    turn.steps[3]!,
    turn.steps[4]!,
    turn.steps[5]!,
    turn.edit,
  ];
  const reply = { ...turn.reply, createdAt: doneAt };
  await playSession(page, [
    turn.session([turn.ask, ...fiveSteps, reply], "idle"),
  ]);
  await page.goto(`/#project/${project.id}`);

  const summary = page
    .getByRole("group", { name: "Agent steps" })
    .getByRole("button");
  await expect(summary).toHaveText("Worked for 41s · 5 steps");
  await expect(summary).toHaveAttribute("aria-expanded", "false");
  await expect(rows(page)).toHaveCount(0);
  await summary.click();
  await expect(summary).toHaveAttribute("aria-expanded", "true");
  await expect(rows(page)).toHaveCount(5);
  await expect(line(page, 4)).toHaveText("Edited Lower third");
  await summary.click();
  await expect(summary).toHaveAttribute("aria-expanded", "false");
  await expect(rows(page)).toHaveCount(0);
});

test("finishing a turn keeps keyboard focus on a focused live edit row", async ({
  page,
  request,
}) => {
  const project = await createProject(request, "Edit row focus");
  const turn = agentTurn(project.id);
  const session = await playSession(page, [
    turn.session(
      [
        turn.ask,
        turn.plan,
        ...turn.steps.slice(0, 12),
        { ...turn.edit, status: "streaming" as const },
      ],
      "running",
    ),
    turn.session([turn.ask, turn.plan, ...turn.steps, turn.reply], "idle"),
  ]);
  await page.goto(`/#project/${project.id}`);

  const editSummary = page.locator(
    `.chat-step[data-step-id="${turn.edit.id}"] summary`,
  );
  await expect(editSummary).toHaveText("Editing Lower third");
  await editSummary.focus();
  await expect(editSummary).toBeFocused();

  await session.advance();
  await expect(editSummary).toHaveText("Edited Lower third");
  await expect(editSummary).toBeFocused();
  await expect(
    page.getByRole("group", { name: "Agent steps" }).getByRole("button"),
  ).toHaveAttribute("aria-expanded", "true");
});

test("a split turn labels each step group with its own count and shows the total duration once", async ({
  page,
  request,
}) => {
  const project = await createProject(request, "Split turn duration");
  const turn = agentTurn(project.id);
  const doneAt = new Date(
    Date.parse(turn.ask.createdAt) + 41_000,
  ).toISOString();
  const reply = { ...turn.reply, createdAt: doneAt };
  await playSession(page, [
    turn.session(
      [
        turn.ask,
        turn.steps[2]!,
        turn.steps[3]!,
        turn.plan,
        turn.steps[4]!,
        turn.steps[5]!,
        turn.edit,
        reply,
      ],
      "idle",
    ),
  ]);
  await page.goto(`/#project/${project.id}`);

  const groups = page.getByRole("group", { name: "Agent steps" });
  await expect(groups).toHaveCount(2);
  await expect(groups.nth(0).getByRole("button")).toHaveText("2 steps");
  await expect(groups.nth(1).getByRole("button")).toHaveText("3 steps");
  const worked = page.locator(".chat-worked");
  await expect(worked).toHaveText("Worked for 41s");

  const ys = await Promise.all([
    groups.nth(0).boundingBox(),
    page.getByText(turn.plan.text).boundingBox(),
    groups.nth(1).boundingBox(),
    page.getByText(/Applied the note\./).boundingBox(),
    worked.boundingBox(),
  ]);
  for (let index = 1; index < ys.length; index++) {
    expect(ys[index]?.y).toBeGreaterThan(ys[index - 1]?.y ?? 0);
  }
});

test("a finished all-failed step group renders plain summary text instead of a no-op button", async ({
  page,
  request,
}) => {
  const project = await createProject(request, "All-failed steps");
  const turn = agentTurn(project.id);
  const doneAt = new Date(
    Date.parse(turn.ask.createdAt) + 15_000,
  ).toISOString();
  await playSession(page, [
    turn.session(
      [
        turn.ask,
        { ...turn.steps[3]!, status: "failed", text: "Missing file A" },
        { ...turn.steps[4]!, status: "failed", text: "Missing file B" },
        { ...turn.reply, createdAt: doneAt },
      ],
      "idle",
    ),
  ]);
  await page.goto(`/#project/${project.id}`);

  const group = page.getByRole("group", { name: "Agent steps" });
  await expect(group.getByRole("button")).toHaveCount(0);
  await expect(group.locator("[aria-expanded]")).toHaveCount(0);
  await expect(group.locator(".chat-steps")).toHaveText(
    "Worked for 15s · 2 steps",
  );
  await expect(rows(page)).toHaveCount(2);
});

test("a staged approval lists each command, keeps raw input collapsed, and answers from the keyboard", async ({
  page,
  request,
}, info) => {
  const project = await createProject(request, "Plain approvals");
  await writeFile(
    join(project.path, "index.html"),
    `<main data-composition-id="main" data-duration="12" data-fps="30"><div id="lt-7f3a" class="clip" data-label="Lower third" data-start="0" data-duration="5" data-track-index="1">Grace Hopper, Rear Admiral</div></main>`,
  );
  const turn = agentTurn(project.id);
  const noteId = "9833c4fb-2f39-49af-bab0-30d39bfda8ed";
  const tool = "mcp__cutroom_studio__timeline_edit";
  const pending: AgentRequest = {
    id: "approval-1",
    kind: "approval",
    title: "Edit Lower third?",
    detail: "2 changes",
    target: "Lower third",
    tool,
    canAllowCutroomEdits: true,
    input: {
      projectId: project.id,
      composition: "index.html",
      expectedRevision: "c0ffee",
      noteId,
      commands: [
        { type: "trim", clipId: "lt-7f3a", edge: "end", to: 180 },
        { type: "setClip", clipId: "lt-7f3a", fadeIn: 9 },
      ],
    },
  };
  const waiting = {
    ...turn.session(
      [
        turn.ask,
        turn.plan,
        ...turn.steps.slice(0, 12),
        { ...turn.edit, status: "streaming" as const },
      ],
      "waiting",
    ),
    pendingRequest: pending,
  };
  await playSession(page, [waiting]);
  let answered: unknown;
  await page.route(
    `**/api/cutroom/agents/sessions/${waiting.id}/responses`,
    async (route) => {
      answered = route.request().postDataJSON();
      await route.fulfill({ json: waiting });
    },
  );
  await page.goto(`/#project/${project.id}`);

  const approval = page.getByRole("region", { name: "Permission request" });
  await expect(approval).toBeVisible();
  await expect(approval.locator(".agent-request-commands li")).toHaveText([
    "Trim end of Lower third to 00:00:06:00",
    "Set fade in to 00:00:00:09 for Lower third",
  ]);
  await approval.screenshot({ path: info.outputPath("staged-approval.png") });
  await expect(approval).not.toContainText("2 changes");
  await expect(approval).toHaveAccessibleDescription(
    "Trim end of Lower third to 00:00:06:00 Set fade in to 00:00:00:09 for Lower third",
  );
  const shown = await approval.innerText();
  for (const raw of [tool, "cutroom_studio", noteId, project.id, "lt-7f3a"])
    expect(shown).not.toContain(raw);

  // Tab walks the controls in the order they read.
  const allow = approval.getByRole("button", { name: "Allow once" });
  await allow.focus();
  for (const name of ["Deny", "Details", "Always allow Cutroom edits"]) {
    await page.keyboard.press("Tab");
    await expect(approval.getByRole("button", { name })).toBeFocused();
  }
  // The lasting grant says what it covers in the same sentence.
  await expect(approval.locator(".agent-request-scope")).toHaveText(
    "Always allow Cutroom edits for this project, in every chat, until you revoke. Shell and native file changes still ask.",
  );
  // The exact request is still there for anyone who asks for it.
  const details = approval.getByRole("button", { name: "Details" });
  await details.focus();
  await page.keyboard.press("Enter");
  await expect(details).toHaveAttribute("aria-expanded", "true");
  await expect(approval.locator("pre")).toContainText(tool);
  await expect(approval.locator("pre")).toContainText(noteId);
  await page.keyboard.press("Enter");
  await expect(approval.locator("pre")).toHaveCount(0);

  await approval.getByRole("button", { name: "Deny" }).focus();
  await page.keyboard.press("Enter");
  await expect
    .poll(() => answered)
    .toMatchObject({
      requestId: "approval-1",
      decision: "deny",
    });
});

test("a command approval shows the whole command below a plain question", async ({
  page,
  request,
}) => {
  const project = await createProject(request, "Command approvals");
  const turn = agentTurn(project.id);
  const command =
    "npx --no-install hyperframes validate compositions/lower-third.html --strict --reporter json";
  const waiting = {
    ...turn.session([turn.ask, turn.plan], "waiting"),
    pendingRequest: {
      id: "approval-2",
      kind: "approval",
      title: "Run this command?",
      target: command,
      tool: "Bash",
      input: { command },
    } satisfies AgentRequest,
  };
  await playSession(page, [waiting]);
  await page.goto(`/#project/${project.id}`);
  const approval = page.getByRole("region", { name: "Permission request" });
  await expect(approval.locator(".agent-request-title")).toHaveText(
    "Run this command?",
  );
  const shell = approval.locator(".agent-request-command");
  await expect(shell).toHaveText(command);
  // Wrapped, never cut off: the command is what is being approved.
  expect(
    await shell.evaluate(
      (element) => element.scrollWidth <= element.clientWidth,
    ),
  ).toBe(true);
  // Only Cutroom's own edits can be allowed for good.
  await expect(
    approval.getByRole("button", { name: "Always allow Cutroom edits" }),
  ).toHaveCount(0);
  await expect(
    approval.getByRole("button", { name: "Allow once" }),
  ).toBeVisible();
  await expect(approval.getByRole("button", { name: "Deny" })).toBeVisible();
});

test("a live timeline approval names its marker and MCP clients receive the reply guidance", async ({
  page,
  request,
  baseURL,
}, info) => {
  const project = await createProject(request, "Live marker approval");
  const turn = agentTurn(project.id);
  const running = turn.session([turn.ask, turn.plan], "running");
  const session = await playSession(page, [
    running,
    {
      ...running,
      status: "waiting",
      pendingRequest: {
        id: "marker-approval",
        kind: "approval",
        title: "Edit the timeline?",
        tool: "mcp__cutroom_studio__timeline_edit",
        input: {
          projectId: project.id,
          expectedRevision: "revision",
          commands: [
            { type: "setMarker", id: "hook", frame: 90, name: "Hook" },
          ],
        },
      },
    },
  ]);
  await page.goto(`/#project/${project.id}`);
  await session.advance();
  const approval = page.getByRole("region", { name: "Permission request" });
  await expect(approval).toBeVisible();
  await expect(approval.locator(".agent-request-commands li")).toHaveText([
    'Add marker "Hook" at 00:00:03:00',
  ]);
  await approval.screenshot({ path: info.outputPath("live-approval.png") });
  await expect(approval.locator("pre")).toHaveCount(0);
  await approval.getByRole("button", { name: "Details" }).click();
  await expect(approval.locator("pre")).toContainText('"frame": 90');
  const client = new Client({ name: "approval-guidance-proof", version: "1" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
        requestInit: { headers: { origin: baseURL! } },
      }),
    );
    expect(client.getInstructions()).toContain(
      "when the user explicitly asks about review notes",
    );
    expect(client.getInstructions()).toContain(
      "when needed to explain a blocker",
    );
  } finally {
    await client.close();
  }
});

test("approval move destinations follow preceding commands without changing the project", async ({
  page,
  request,
}) => {
  const project = await createProject(request, "Sequential approval");
  await writeFile(
    join(project.path, "index.html"),
    `<main data-composition-id="main" data-duration="48" data-fps="24"><div id="cta" class="clip" data-label="Call to action" data-start="30" data-duration="2">Try it</div></main>`,
  );
  const before = await (
    await request.get(`/api/cutroom/projects/${project.id}/timeline`)
  ).json();
  const turn = agentTurn(project.id);
  await playSession(page, [
    {
      ...turn.session([], "waiting"),
      pendingRequest: {
        id: "sequential-approval",
        kind: "approval",
        title: "Edit Call to action?",
        tool: "mcp__cutroom_studio__timeline_edit",
        input: {
          projectId: project.id,
          expectedRevision: before.revision,
          commands: [
            { type: "move", clipIds: ["cta"], by: -144 },
            { type: "move", clipIds: ["cta"], by: 24 },
          ],
        },
      },
    },
  ]);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".agent-request-commands li")).toHaveText([
    "Move Call to action to 00:00:24:00",
    "Move Call to action to 00:00:25:00",
  ]);
  expect(
    await (
      await request.get(`/api/cutroom/projects/${project.id}/timeline`)
    ).json(),
  ).toEqual(before);
});
