import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import type { APIRequestContext, Page } from "@playwright/test";
import { openProjectHistory } from "../src/server/history/projectHistory";
import { ProjectSchema, SourceSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";
import { historyStep, readRow } from "./menus";

/** Three cards far enough apart that showing the last one scrolls the source. */
const cards = Array.from(
  { length: 3 },
  (_, index) =>
    `<div id="card-${index + 1}" class="clip" style="position:absolute;inset:0;color:#fff;font-size:64px" data-start="${index * 2}" data-duration="2" data-track-index="0">Card ${["one", "two", "three"][index]}</div>${"\n<!-- spacer -->".repeat(40)}`,
).join("\n");

async function cardsProject(request: APIRequestContext) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Code panel", duration: 6 },
      })
    ).json(),
  );
  const index = join(project.path, "index.html");
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      /(<main[^>]*>)[\s\S]*<\/main>/,
      `$1\n${cards}\n</main>`,
    ),
  );
  return { project, index };
}

async function openCode(page: Page) {
  await expect(page.locator("[data-clip]")).toHaveCount(3);
  await page.keyboard.press("Control+Alt+C");
  const code = page.getByRole("region", { name: "Code" });
  await expect(code.locator(".cm-content")).toContainText("<!doctype html>");
  return code;
}

/** Selects the first match of `text` with the editor's own search, as a person would. */
async function find(
  page: Page,
  code: ReturnType<Page["locator"]>,
  text: string,
) {
  await code.locator(".cm-content").click();
  await page.keyboard.press("Control+f");
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
}

test("an unreadable history log leaves the editor open and source saves working", async ({
  page,
  request,
}) => {
  test.skip(process.platform === "win32" || process.getuid?.() === 0);
  const { project, index } = await cardsProject(request);
  const historyRoot = resolve(
    process.env.CUTROOM_E2E_DIR ?? ".cutroom-dev/e2e",
    "data",
    "history",
  );
  const prepared = await openProjectHistory({
    projectDir: project.path,
    historyRoot,
  });
  await prepared.close();
  const log = join(historyRoot, prepared.projectId, "log.jsonl");
  const originalLog = await readFile(log, "utf8");
  const originalSource = await readFile(index, "utf8");
  const route = `/api/cutroom/projects/${project.id}`;
  await chmod(log, 0o000);
  try {
    const timeline = await request.get(`${route}/timeline`);
    expect(timeline.status(), await timeline.text()).toBe(200);
    const { revision } = TimelineViewSchema.parse(await timeline.json());
    const edit = await request.post(`${route}/commands`, {
      data: {
        expectedRevision: revision,
        commands: [{ type: "setTrack", index: 0, name: "Edited track" }],
      },
    });
    expect(edit.status(), await edit.text()).toBe(200);
    expect(
      TimelineViewSchema.parse(await edit.json()).timeline.tracks,
    ).toContainEqual(
      expect.objectContaining({ index: 0, name: "Edited track" }),
    );
    const history = await request.get(`${route}/history`);
    expect(history.status()).toBe(200);
    expect(await history.json()).toMatchObject({
      canUndo: false,
      canRedo: false,
      entries: [],
    });
    expect(
      (await request.post(`${route}/history/undo`, { data: {} })).status(),
    ).toBe(503);

    await page.goto(`/#project/${project.id}`);
    const code = await openCode(page);
    await expect(
      page.getByRole("status").filter({ hasText: "Undo is unavailable" }),
    ).toBeVisible();
    expect(await readRow(page, "Project", /^Undo/)).toMatchObject({
      enabled: false,
    });
    expect(await readRow(page, "Project", /^Redo/)).toMatchObject({
      enabled: false,
    });
    await find(page, code, "Card one");
    await page.keyboard.type("Card saved without Undo");
    await expect(code.getByText("Edited", { exact: true })).toBeVisible();
    await page.keyboard.press("Control+s");
    await expect(code.getByText("Edited", { exact: true })).toHaveCount(0);
    expect(await readFile(index, "utf8")).toBe(
      originalSource.replace("Card one", "Card saved without Undo"),
    );
    await expect(
      page.frameLocator("iframe[data-live]").locator("#card-1"),
    ).toHaveText("Card saved without Undo");
  } finally {
    await chmod(log, 0o644);
  }
  expect(await readFile(log, "utf8")).toBe(originalLog);
  await page.reload();
  await expect(page.locator("[data-clip]")).toHaveCount(3);
  await expect(
    page.getByText("Undo is unavailable", { exact: true }),
  ).toHaveCount(0);
});

test("saving a new picture track updates its layer in the viewer and the clean source buffer", async ({
  page,
  request,
}) => {
  const { project, index } = await cardsProject(request);
  const route = `/api/cutroom/projects/${project.id}`;
  const view = TimelineViewSchema.parse(
    await (await request.get(`${route}/timeline`)).json(),
  );
  const trim = await request.post(`${route}/commands`, {
    data: {
      expectedRevision: view.revision,
      commands: [{ type: "trim", clipId: "card-1", edge: "end", to: 59 }],
    },
  });
  expect(trim.ok(), await trim.text()).toBe(true);
  const before = await readFile(index, "utf8");
  await page.goto(`/#project/${project.id}`);
  const code = await openCode(page);
  await find(page, code, 'data-track-index="0">Card one');
  await page.keyboard.insertText('data-track-index="5">Card one');
  await expect(code.getByText("Edited", { exact: true })).toBeVisible();
  await page.keyboard.press("Control+s");
  await expect(code.getByText("Edited", { exact: true })).toHaveCount(0);
  await page.keyboard.press("Control+Home");
  await expect(code.locator(".cm-content")).toContainText("z-index:5");
  await expect(
    page.frameLocator("iframe[data-live]").locator("#card-1"),
  ).toHaveCSS("z-index", "5");
  await historyStep(page, "Undo");
  await expect.poll(() => readFile(index, "utf8")).toBe(before);
});

test("the code panel saves an edit as one undo step, and the preview and buffer follow it", async ({
  page,
  request,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const { project, index } = await cardsProject(request);
  const original = await readFile(index, "utf8");
  await page.goto(`/#project/${project.id}`);
  const code = await openCode(page);
  await expect(
    code.getByRole("button", { name: "index.html", exact: true }),
  ).toHaveAttribute("aria-current", "true");
  // Fonts and other files that are not source are listed but never opened as text.
  await code.getByText("assets", { exact: true }).click();
  await code.getByText("fonts", { exact: true }).click();
  await expect(
    code.getByText("Oswald-var.woff2", { exact: true }),
  ).toBeVisible();
  await expect(
    code.getByRole("button", { name: "Oswald-var.woff2" }),
  ).toHaveCount(0);

  await find(page, code, "Card one");
  await page.keyboard.type("Card edited");
  await expect(code.getByText("Edited", { exact: true })).toBeVisible();
  await page.keyboard.press("Control+s");
  await expect(code.getByText("Edited", { exact: true })).toHaveCount(0);
  expect(await readFile(index, "utf8")).toBe(
    original.replace("Card one", "Card edited"),
  );
  await expect(
    page.frameLocator("iframe[data-live]").locator("#card-1"),
  ).toHaveText("Card edited");

  // The project's undo takes the save back, and the clean buffer follows the file.
  await historyStep(page, "Undo");
  await expect.poll(() => readFile(index, "utf8")).toBe(original);
  await expect(code.locator(".cm-activeLine")).toContainText("Card one");
  await expect(code.getByText("Edited", { exact: true })).toHaveCount(0);
  await expect(
    page.frameLocator("iframe[data-live]").locator("#card-1"),
  ).toHaveText("Card one");

  // The key closes the panel from inside the editor and keeps it closed on reload.
  await code.locator(".cm-content").click();
  await page.keyboard.press("Control+Alt+C");
  await expect(code).toBeHidden();
  await page.reload();
  await expect(page.locator("[data-clip]")).toHaveCount(3);
  await expect(page.getByRole("region", { name: "Code" })).toBeHidden();
  expect(errors).toEqual([]);
});

test("the close button hides the code panel, keeps unsaved edits, and hands the keyboard to the timeline", async ({
  page,
  request,
}) => {
  const { project } = await cardsProject(request);
  await page.addInitScript(() => {
    const held: string[] = [];
    Object.assign(window, {
      held,
      cutroomDesktop: { closeHeld: async (why: string) => void held.push(why) },
    });
  });
  await page.goto(`/#project/${project.id}`);
  const code = await openCode(page);
  await find(page, code, "Card one");
  await page.keyboard.type("Card edited");
  await expect(code.getByText("Edited", { exact: true })).toBeVisible();

  // The desktop window has no browser prompt, so the page says what holds it open.
  page.once("dialog", (dialog) => dialog.dismiss());
  await page.close({ runBeforeUnload: true });
  await expect
    .poll(() => page.evaluate(() => Reflect.get(window, "held")))
    .toEqual([
      "Save or discard your changes in index.html before closing Cutroom.",
    ]);
  await expect(page.locator(".toast")).toContainText("Unsaved changes");

  await code.getByRole("button", { name: "Close code" }).click();
  await expect(code).toBeHidden();
  await expect(page.locator(".edit-timeline")).toBeFocused();

  await page.keyboard.press("Control+Alt+C");
  await expect(code.getByText("Edited", { exact: true })).toBeVisible();
  await expect(code.locator(".cm-content")).toContainText("Card edited");
});

test("selecting a clip shows its element in the source without taking the keyboard", async ({
  page,
  request,
}) => {
  const { project } = await cardsProject(request);
  await page.goto(`/#project/${project.id}`);
  const code = await openCode(page);
  await page.locator('[data-clip="card-3"]').click();
  await expect(code.locator(".cm-activeLine")).toContainText('id="card-3"');
  await expect(code.locator(".cm-activeLine")).toBeInViewport();
  await page.locator('[data-clip="card-1"]').click();
  await expect(code.locator(".cm-activeLine")).toContainText('id="card-1"');
  expect(
    await page.evaluate(() => !!document.activeElement?.closest(".cm-editor")),
  ).toBe(false);
});

test("an agent's write refreshes a clean buffer and is a conflict over an edited one, never overwritten", async ({
  page,
  request,
  baseURL,
}) => {
  const { project, index } = await cardsProject(request);
  await page.goto(`/#project/${project.id}`);
  const code = await openCode(page);

  const agent = new Client({ name: "code-panel-agent", version: "1.0.0" });
  await agent.connect(
    new StreamableHTTPClientTransport(new URL(`${baseURL}/mcp`), {
      requestInit: { headers: { origin: baseURL! } },
    }),
  );
  const write = async (from: string, to: string) => {
    const source = z
      .object({ structuredContent: z.object({ result: SourceSchema }) })
      .parse(
        await agent.callTool({
          name: "source_read",
          arguments: { projectId: project.id, path: "index.html" },
        }),
      ).structuredContent.result;
    const written = await agent.callTool({
      name: "source_write",
      arguments: {
        projectId: project.id,
        path: "index.html",
        content: source.content.replace(from, to),
        expectedVersion: source.version,
      },
    });
    expect(written.isError).toBeFalsy();
  };
  try {
    // Lines far from the view are not drawn: the clip's jump brings its line on screen.
    await page.locator('[data-clip="card-1"]').click();
    await expect(code.locator(".cm-activeLine")).toContainText("Card one");
    await write("Card one", "Card by agent");
    await expect(code.locator(".cm-activeLine")).toContainText("Card by agent");
    await expect(code.getByRole("alert")).toHaveCount(0);

    await find(page, code, "Card three");
    await page.keyboard.type("Card by person");
    await write("Card two", "Card two by agent");
    const alert = code.getByRole("alert");
    await expect(alert).toContainText("Changed outside the code panel.");
    // Saving is refused while the conflict stands: the agent's text stays on disk.
    await page.keyboard.press("Control+s");
    await expect(alert).toBeVisible();
    const agents = await readFile(index, "utf8");
    expect(agents).toContain("Card two by agent");
    expect(agents).not.toContain("Card by person");

    await alert.getByRole("button", { name: "Save mine" }).click();
    await expect(alert).toHaveCount(0);
    await expect
      .poll(() => readFile(index, "utf8"))
      .toBe(
        agents
          .replace("Card three", "Card by person")
          .replace("Card two by agent", "Card two"),
      );
  } finally {
    await agent.close();
  }
});

test("an outside change that is undone clears its conflict, and Save works again", async ({
  page,
  request,
}) => {
  const { project, index } = await cardsProject(request);
  await page.goto(`/#project/${project.id}`);
  const code = await openCode(page);
  const original = await readFile(index, "utf8");
  await find(page, code, "Card three");
  await page.keyboard.type("Card by person");

  const alert = code.getByRole("alert");
  await writeFile(index, original.replace("Card two", "Card two outside"));
  await expect(alert).toContainText("Changed outside the code panel.");
  await writeFile(index, original);
  await expect(alert).toHaveCount(0);
  await expect(code.getByText("Edited", { exact: true })).toBeVisible();

  await page.keyboard.press("Control+s");
  await expect(code.getByText("Edited", { exact: true })).toHaveCount(0);
  expect(await readFile(index, "utf8")).toBe(
    original.replace("Card three", "Card by person"),
  );

  // Discarding on the way out takes the file as it is on disk now.
  await find(page, code, "Card by person");
  await page.keyboard.type("Card half typed");
  await writeFile(index, original.replace("Card three", "Card by agent"));
  await expect(alert).toBeVisible();
  await page.getByRole("button", { name: "Projects", exact: true }).click();
  await page.getByRole("button", { name: "Discard", exact: true }).click();
  await expect(alert).toHaveCount(0);
  await expect(code.locator(".cm-content")).toContainText("Card by agent");
  await expect(code.getByText("Edited", { exact: true })).toHaveCount(0);

  // Discarding edits to a deleted file leaves nothing unsaved to warn about.
  const warns = () =>
    page.evaluate(
      () =>
        !window.dispatchEvent(new Event("beforeunload", { cancelable: true })),
    );
  await find(page, code, "Card by agent");
  await page.keyboard.type("Card half typed");
  expect(await warns()).toBe(true);
  await rm(index);
  await expect(alert).toContainText("Deleted outside the code panel.");
  await alert.getByRole("button", { name: "Discard" }).click();
  await expect(alert).toHaveCount(0);
  await expect.poll(warns).toBe(false);
});

test("a missing composition root offers the source and undo from the timeline", async ({
  page,
  request,
}) => {
  const { project } = await cardsProject(request);
  const path = `/api/cutroom/projects/${project.id}/source`;
  const original = SourceSchema.parse(await (await request.get(path)).json());
  const broken = original.content.replace(/ data-composition-id="[^"]+"/, "");
  expect(broken).not.toBe(original.content);
  const saved = await request.put(path, {
    data: {
      path: "index.html",
      expectedVersion: original.version,
      content: broken,
    },
  });
  expect(saved.ok()).toBe(true);

  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  await expect(timeline.getByRole("alert")).toHaveText(
    "index.html has no composition to edit. Add data-composition-id to its root element, or undo the last change.",
  );
  await timeline.getByRole("button", { name: "Open source" }).click();
  const code = page.getByRole("region", { name: "Code" });
  await expect(
    code.getByRole("button", { name: "index.html", exact: true }),
  ).toHaveAttribute("aria-current", "true");
  await timeline.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(timeline.locator("[data-clip]")).toHaveCount(3);
});

test("New file and New folder make source files by the project's path rules, each one undo step", async ({
  page,
  request,
}) => {
  const { project } = await cardsProject(request);
  await page.goto(`/#project/${project.id}`);
  const code = await openCode(page);
  const files = code.getByRole("navigation", { name: "Project files" });
  const exists = (path: string) =>
    readFile(join(project.path, path), "utf8").then(
      () => true,
      () => false,
    );

  // A refused name keeps the field open to correct it.
  await files.getByRole("button", { name: "New file" }).click();
  const fileName = files.getByRole("textbox", { name: "New file name" });
  await expect(fileName).toBeFocused();
  await page.keyboard.type("package.json");
  await page.keyboard.press("Enter");
  await expect(
    page.getByText("tool configuration are protected"),
  ).toBeVisible();
  await fileName.fill("index.html");
  await page.keyboard.press("Enter");
  await expect(page.getByText("index.html already exists.")).toBeVisible();
  await fileName.fill("look.css");
  await page.keyboard.press("Enter");
  await expect(fileName).toHaveCount(0);
  await expect(files.getByRole("button", { name: "look.css" })).toHaveAttribute(
    "aria-current",
    "true",
  );

  // The new file has the keyboard, so typing goes into it and Save writes it.
  await expect(code.locator(".cm-content")).toBeFocused();
  await page.keyboard.type("main ");
  await page.keyboard.press("Control+s");
  await expect
    .poll(() => readFile(join(project.path, "look.css"), "utf8"))
    .toBe("main ");

  // A folder comes with its first file, and naming neither leaves nothing behind.
  await files.getByRole("button", { name: "New folder" }).click();
  await page.keyboard.type("scenes");
  await page.keyboard.press("Enter");
  await expect(files.getByText("scenes", { exact: true })).toBeVisible();
  await expect(fileName).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(files.getByText("scenes", { exact: true })).toHaveCount(0);
  await expect(files.getByRole("button", { name: "New file" })).toBeFocused();
  await files.getByRole("button", { name: "New folder" }).click();
  await page.keyboard.type("scenes");
  await page.keyboard.press("Enter");
  await page.keyboard.type("orbit.js");
  await page.keyboard.press("Enter");
  await expect(files.getByRole("button", { name: "orbit.js" })).toHaveAttribute(
    "aria-current",
    "true",
  );
  expect(await exists("scenes/orbit.js")).toBe(true);

  await files.getByText("scenes", { exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "New file", exact: true }).click();
  await expect(fileName).toBeFocused();
  await page.keyboard.type("moon.js");
  // Clicking away makes the file too, and leaves what was clicked open.
  await files.getByRole("button", { name: "look.css" }).click();
  await expect(files.getByRole("button", { name: "moon.js" })).toBeVisible();
  await expect(files.getByRole("button", { name: "look.css" })).toHaveAttribute(
    "aria-current",
    "true",
  );
  expect(await exists("scenes/moon.js")).toBe(true);

  await historyStep(page, "Undo");
  await expect(files.getByRole("button", { name: "moon.js" })).toHaveCount(0);
  await historyStep(page, "Undo");
  await expect(files.getByText("scenes", { exact: true })).toHaveCount(0);
  expect(await exists("scenes/orbit.js")).toBe(false);
  await historyStep(page, "Redo");
  await expect.poll(() => exists("scenes/orbit.js")).toBe(true);
  expect(await exists("look.css")).toBe(true);
});

test("a file is renamed, duplicated and deleted from its menu, keeping what is typed in it", async ({
  page,
  request,
}) => {
  const { project } = await cardsProject(request);
  const source = await readFile(join(project.path, "index.html"), "utf8");
  await writeFile(join(project.path, "look.css"), "main {}\n");
  await writeFile(
    join(project.path, "index.html"),
    source.replace("</head>", '<link rel="stylesheet" href="look.css"></head>'),
  );
  await page.goto(`/#project/${project.id}`);
  const code = await openCode(page);
  const files = code.getByRole("navigation", { name: "Project files" });
  const row = (name: string) =>
    files.getByRole("button", { name, exact: true });
  const choose = async (name: string, item: string) => {
    await row(name).click({ button: "right" });
    await page.getByRole("menuitem", { name: item, exact: true }).click();
  };
  const read = (path: string) =>
    readFile(join(project.path, path), "utf8").catch(() => null);

  await row("look.css").click();
  await expect(row("look.css")).toHaveAttribute("aria-current", "true");
  await code.locator(".cm-content").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("p {{}");
  await expect(code.getByText("Edited")).toBeVisible();
  await choose("look.css", "Rename");
  await expect(
    files.getByRole("textbox", { name: "Rename look.css" }),
  ).toBeFocused();
  await page.keyboard.type("warm");
  await page.keyboard.press("Enter");
  await expect(row("warm.css")).toHaveAttribute("aria-current", "true");
  await expect(row("look.css")).toHaveCount(0);
  expect(await read("index.html")).toContain('href="warm.css"');
  await expect(code.getByText("Edited")).toBeVisible();
  await code.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => read("warm.css")).toContain("p {");

  await choose("warm.css", "Duplicate");
  await expect(row("warm copy.css")).toBeVisible();
  expect(await read("warm copy.css")).toBe(await read("warm.css"));

  // Nothing uses the copy, so it goes at once. The original asks first.
  await choose("warm copy.css", "Delete");
  await expect(row("warm copy.css")).toHaveCount(0);
  await choose("warm.css", "Delete");
  const ask = page.getByRole("dialog", { name: "Remove warm.css?" });
  await expect(ask).toContainText("1 use");
  await ask.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(row("warm.css")).toHaveCount(0);
  await historyStep(page, "Undo");
  await expect(row("warm.css")).toBeVisible();

  // A scene open on the timeline keeps its place under a new name, and closes when it is deleted.
  await mkdir(join(project.path, "scenes"));
  await writeFile(
    join(project.path, "scenes/card.html"),
    `<!doctype html><html><body><div data-composition-id="card" data-width="1920" data-height="1080" data-duration="2"><p id="word" class="clip" data-start="0" data-duration="2" data-track-index="0">Card</p></div></body></html>`,
  );
  await writeFile(
    join(project.path, "index.html"),
    (await read("index.html"))!.replace(
      "</main>",
      '<div id="scene" class="clip" data-composition-id="card" data-composition-src="scenes/card.html" data-start="0" data-duration="2" data-track-index="3"></div></main>',
    ),
  );
  await page.locator('[data-clip="scene"]').dblclick();
  const word = page.locator('[data-clip="word"]');
  await expect(word).toBeVisible();
  await files.getByText("scenes", { exact: true }).click();
  await expect(row("card.html")).toBeVisible();
  await choose("card.html", "Rename");
  await page.keyboard.type("opening");
  await page.keyboard.press("Enter");
  await expect(row("opening.html")).toBeFocused();
  await expect(
    page.locator(".edit-timeline").getByText("opening", { exact: true }),
  ).toBeVisible();
  await expect(word).toBeVisible();
  await choose("opening.html", "Delete");
  await page
    .getByRole("dialog", { name: "Remove opening.html?" })
    .getByRole("button", { name: "Remove", exact: true })
    .click();
  await expect(word).toHaveCount(0);
  await expect(page.locator('[data-clip="scene"]')).toBeVisible();

  await row("index.html").click({ button: "right" });
  await expect(
    page.getByRole("menuitem", { name: "Duplicate", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("menuitem", { name: "Delete", exact: true }),
  ).toHaveCount(0);
});
