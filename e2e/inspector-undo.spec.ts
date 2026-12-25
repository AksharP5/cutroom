import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { APIRequestContext, Page } from "@playwright/test";
import { z } from "zod";
import { ProjectSchema } from "../src/shared/project";
import { blockFont } from "../tests/test-font";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";

type Write = {
  /** The write's route under the project's API path. */
  route: string;
  /** Files written over the new project, such as its index.html. */
  files: Record<string, string>;
  /** The file the write changes. */
  file: string;
  /** Make the write from the Inspector once the editor is open. */
  edit: (page: Page) => Promise<void>;
};

const motion = `<!doctype html><html><head><script src="assets/vendor/gsap.min.js"></script></head><body>
<main id="root" data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="3">
<div id="card" class="clip" data-start="0" data-duration="3" data-track-index="0" style="width:100px;height:80px;background:#00ff00"></div>
<div id="other" class="clip" data-start="0" data-duration="3" data-track-index="1" style="width:80px;height:40px;background:#5577dd"></div>
</main><script>
const tl = gsap.timeline({paused:true});
tl.fromTo('#card', { x: 0 }, { x: 200, duration: 2, ease: 'none' }, 0);
window.__timelines ??= {};
window.__timelines['main'] = tl;
</script></body></html>`;

const slate = "compositions/slate.html";
const scene = "compositions/scene.html";
const inspector = (page: Page) =>
  page.getByRole("complementary", { name: "Inspector" });
const binding = `<!doctype html><html data-composition-variables='[{"id":"title","type":"string","label":"Title","default":"Quarterly"}]'><body><main data-composition-id="main" data-width="640" data-height="360" data-duration="2"><p id="caption" class="clip" data-start="0" data-duration="2" data-track-index="0">Plain words</p></main></body></html>`;
async function wordsVariable(page: Page, option: string) {
  await page.locator('.tl-lanes [data-clip="caption"]').click();
  await inspector(page)
    .getByRole("combobox", { name: "Words variable", exact: true })
    .click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

const writes: Record<string, Write> = {
  motion: {
    route: "/motion",
    files: { "index.html": motion },
    file: "index.html",
    edit: async (page) => {
      await page.locator('[data-clip="card"]').click();
      const x = page.getByRole("textbox", {
        name: "Motion 1 to x",
        exact: true,
      });
      await expect(x).toHaveValue("200");
      await x.fill("400");
      await x.press("Enter");
    },
  },
  "layer text": {
    route: "/layer-text",
    files: {
      "index.html": `<!doctype html><html><body><main data-composition-id="main" data-no-timeline data-width="640" data-height="360" data-fps="30" data-duration="4"><div id="slate" class="clip" data-composition-id="slate" data-composition-src="${slate}" data-start="0" data-duration="4" data-track-index="0" data-width="640" data-height="360"></div></main></body></html>`,
      [slate]: `<template id="slate-template"><div id="slate-root" data-composition-id="slate" data-no-timeline data-width="640" data-height="360" data-fps="30" data-duration="4"><div id="graphic" class="clip" data-start="0" data-duration="4" data-track-index="0"><h2 id="heading">Field notes</h2><p id="subtitle">Spring release</p></div></div></template>`,
    },
    file: slate,
    edit: async (page) => {
      await page.locator('.tl-lanes [data-clip="slate"]').dblclick();
      await page.locator('.tl-lanes [data-clip="graphic"]').click();
      await inspector(page)
        .getByRole("combobox", { name: "Text layer" })
        .click();
      await page.getByRole("option", { name: "subtitle", exact: true }).click();
      const field = inspector(page).getByRole("textbox", {
        name: "Layer text",
        exact: true,
      });
      await expect(field).toHaveValue("Spring release");
      await field.fill("Autumn release");
      await field.press("Enter");
    },
  },
  "scene variable": {
    route: "/variables/instance",
    files: {
      "index.html": `<!doctype html><html><body><main data-composition-id="main" data-width="640" data-height="240" data-duration="1" data-no-timeline><div id="host" class="clip" data-composition-id="scene" data-composition-src="${scene}" data-start="0" data-duration="1" data-track-index="0" data-width="320" data-height="240"></div></main></body></html>`,
      [scene]: `<template><main id="scene" data-composition-id="scene" data-width="320" data-height="240" data-duration="1" data-no-timeline data-composition-variables='[{"id":"headline","type":"string","label":"Scene headline","default":"Inherited"}]'><p id="headline" class="clip" data-var-text="headline" data-start="0" data-duration="1" data-track-index="0">Fallback</p></main></template>`,
    },
    file: "index.html",
    edit: async (page) => {
      await page.locator('.tl-lanes [data-clip="host"]').click();
      const headline = page
        .getByRole("region", { name: "Scene variables" })
        .getByRole("textbox", { name: "Scene headline" });
      await expect(headline).toHaveValue("Inherited");
      await headline.fill("Only here");
      await headline.press("Enter");
    },
  },
  "variable default": {
    route: "/variables/default",
    files: {
      "index.html": `<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="1" data-no-timeline data-composition-variables='[{"id":"headline","type":"string","label":"Headline","default":"Release preview"}]'><h1 id="headline" class="clip" data-start="0" data-duration="1" data-track-index="0" data-var-text="headline">Fallback</h1></main></body></html>`,
    },
    file: "index.html",
    edit: async (page) => {
      const field = inspector(page).getByRole("textbox", {
        name: "Headline",
        exact: true,
      });
      await expect(field).toHaveValue("Release preview");
      await field.fill("Ready to publish");
      await field.press("Enter");
      await inspector(page)
        .getByRole("button", { name: "Set default" })
        .click();
    },
  },
  "variable binding": {
    route: "/variables/bind",
    files: { "index.html": binding },
    file: "index.html",
    edit: (page) => wordsVariable(page, "Title (title)"),
  },
  "new variable": {
    route: "/variables/declare",
    files: { "index.html": binding },
    file: "index.html",
    edit: (page) => wordsVariable(page, "New variable…"),
  },
  // The dialog keeps Undo out until the font is added, unless it is closed first.
  "font import": {
    route: "/fonts/import",
    files: {},
    file: "index.html",
    edit: (page) =>
      addFontThenClose(page, blockFont({ family: "Cutroom Block" })),
  },
};

async function addFontThenClose(page: Page, font: Uint8Array) {
  await page.locator('.tl-lanes [data-clip="headline"]').click();
  await inspector(page)
    .locator("summary", { hasText: /^Style$/ })
    .click();
  await inspector(page)
    .getByRole("combobox", { name: "Font", exact: true })
    .click();
  await page.getByRole("option", { name: "Add font...", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add font" });
  // Escape is lost on a search field disabled in the same frame. A person's click on Import files
  // has already taken focus from it.
  const chooser = page.waitForEvent("filechooser");
  await dialog.getByRole("button", { name: "Import files" }).click();
  await (
    await chooser
  ).setFiles({
    name: "block.ttf",
    mimeType: "font/ttf",
    buffer: Buffer.from(font),
  });
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
}

/** Holds the reply to each write on `route` until `release`; `sent` settles once the server has it. */
async function holdReplies(page: Page, route: string) {
  let answered!: () => void;
  const sent = new Promise<void>((resolve) => (answered = resolve));
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route(route, async (held) => {
    if (held.request().method() === "GET") return held.continue();
    const response = await held.fetch();
    answered();
    await released;
    await held.fulfill({ response });
  });
  return { sent, release };
}

const historyEntries = async (request: APIRequestContext, url: string) =>
  z
    .object({
      entries: z.array(z.object({ id: z.string(), undone: z.boolean() })),
    })
    .parse(await (await request.get(`${url}/history`)).json()).entries;

async function open(request: APIRequestContext, name: string, write: Write) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name, width: 640, height: 360, duration: 3 },
      })
    ).json(),
  );
  await mkdir(join(project.path, "compositions"), { recursive: true });
  for (const [path, text] of Object.entries(write.files))
    await writeFile(join(project.path, path), text);
  return project;
}

for (const [name, write] of Object.entries(writes))
  for (const laterNote of [false, true])
    test(
      laterNote
        ? `an Undo pressed before a ${name} write answers leaves another tab's later note alone`
        : `an Undo pressed before a ${name} write answers takes back that write`,
      async ({ page, request }) => {
        const project = await open(request, name, write);
        const url = `/api/cutroom/projects/${project.id}`;
        const file = join(project.path, write.file);
        const before = await readFile(file, "utf8");
        await page.goto(`/#project/${project.id}`);
        await waitForPreview(page);
        // The server makes the write, but its reply reaches the page only after Undo is pressed.
        const { sent, release } = await holdReplies(
          page,
          `**${url}${write.route}`,
        );
        await write.edit(page);
        await sent;
        const after = await readFile(file, "utf8");
        expect(after).not.toBe(before);
        await page.keyboard.press("Control+z");
        if (!laterNote) {
          release();
          await expect.poll(() => readFile(file, "utf8")).toBe(before);
          return;
        }
        // Another tab leaves a note before the reply arrives. The Undo was pressed for this
        // write, so it is refused rather than taking the note.
        const note = await request.post(`${url}/annotations`, {
          data: { kind: "comment", body: "From another tab", time: 0 },
        });
        const noteEntry = note.headers()["x-cutroom-history-entry"];
        expect(noteEntry).toBeTruthy();
        release();
        await expect(
          page.getByText(
            "The next history action changed. Use Undo or Redo again.",
          ),
        ).toBeVisible();
        const entries = await historyEntries(request, url);
        expect(entries.find(({ id }) => id === noteEntry)?.undone).toBe(false);
        expect(await readFile(file, "utf8")).toBe(after);
      },
    );

test("an Undo pressed before a refused font import leaves another tab's later note alone", async ({
  page,
  request,
}) => {
  const project = await open(request, "Refused font", writes["font import"]!);
  const url = `/api/cutroom/projects/${project.id}`;
  const seen = await request.post(`${url}/annotations`, {
    data: { kind: "comment", body: "Seen before Undo", time: 0 },
  });
  expect(seen.ok()).toBe(true);
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const { sent, release } = await holdReplies(page, `**${url}/fonts/import`);
  await addFontThenClose(page, new TextEncoder().encode("not a font"));
  await sent;
  await page.keyboard.press("Control+z");
  const note = await request.post(`${url}/annotations`, {
    data: { kind: "comment", body: "From another tab", time: 0 },
  });
  const noteEntry = note.headers()["x-cutroom-history-entry"];
  expect(noteEntry).toBeTruthy();
  release();
  await expect(
    page.getByText("The next history action changed. Use Undo or Redo again."),
  ).toBeVisible();
  expect(
    (await historyEntries(request, url)).find(({ id }) => id === noteEntry)
      ?.undone,
  ).toBe(false);
});

test("a timeline edit made after a motion edit that waits behind a note save lands after it", async ({
  page,
  request,
}) => {
  const project = await open(request, "Motion then delete", writes.motion!);
  const url = `/api/cutroom/projects/${project.id}`;
  const file = join(project.path, "index.html");
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const { sent, release } = await holdReplies(page, `**${url}/annotations`);
  await page.keyboard.press("c");
  const picture = await page.locator(".edit-picture").boundingBox();
  await page.mouse.click(
    picture!.x + picture!.width / 2,
    picture!.y + picture!.height / 2,
  );
  await page.getByLabel("What should change?").fill("Hold this save");
  await page.keyboard.press("Enter");
  await sent;
  await writes.motion!.edit(page);
  await page.locator('[data-clip="other"]').click();
  await page.keyboard.press("x");
  release();
  await expect.poll(() => readFile(file, "utf8")).not.toContain('id="other"');
  expect(await readFile(file, "utf8")).toContain("x: 400");
});
