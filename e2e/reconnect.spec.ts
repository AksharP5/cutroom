import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { APIRequestContext, Page, WebSocketRoute } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";

const openProject = async (
  page: Page,
  request: APIRequestContext,
  name: string,
) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name, duration: 60 },
      })
    ).json(),
  );
  let open: WebSocketRoute | undefined;
  let away = false;
  let ready = 0;
  await page.routeWebSocket(
    new RegExp(`/projects/${project.id}/events`),
    (socket) => {
      if (away) return void socket.close({ code: 1012 });
      open = socket;
      const server = socket.connectToServer();
      server.onMessage((message) => {
        socket.send(message);
        if (String(message).startsWith("event: ready")) ready++;
      });
    },
  );
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  await expect.poll(() => ready).toBe(1);
  const drop = async () => {
    away = true;
    await open?.close({ code: 1012 });
  };
  const back = async () => {
    const before = ready;
    away = false;
    await expect.poll(() => ready, { timeout: 10_000 }).toBeGreaterThan(before);
  };
  const edit = async (path: string, change: (text: string) => string) => {
    const file = join(project.path, path);
    await writeFile(file, change(await readFile(file, "utf8")));
  };
  return { project, drop, back, edit };
};
const headline = (page: Page) =>
  page.frameLocator("iframe[data-live]").locator("#headline");

const spacing = (page: Page) =>
  headline(page).evaluate((title) => getComputedStyle(title).letterSpacing);
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>';

test("a tab shows what changed on disk while it was disconnected", async ({
  page,
  request,
}) => {
  const { project, drop, back, edit } = await openProject(
    page,
    request,
    "Before",
  );
  const asset = (name: string) => join(project.path, "assets", name);
  const listed = (name: string) => page.locator(`[data-path="assets/${name}"]`);
  await mkdir(join(project.path, "assets"), { recursive: true });
  await writeFile(asset("old.svg"), svg);
  await writeFile(
    join(project.path, "look.css"),
    "#headline { letter-spacing: 1px; }",
  );
  await edit("index.html", (html) =>
    html.replace("</head>", '<link rel="stylesheet" href="look.css" /></head>'),
  );
  await expect.poll(() => spacing(page).catch(() => "")).toBe("1px");
  await expect(listed("old.svg")).toBeVisible();

  await drop();
  await edit("look.css", (css) => css.replace("1px", "7px"));
  await rm(asset("old.svg"));
  await writeFile(asset("new.svg"), svg);
  const note = await request.post(
    `/api/cutroom/projects/${project.id}/annotations`,
    { data: { kind: "comment", body: "Left while away", time: 0 } },
  );
  expect(note.ok()).toBe(true);
  await back();
  await expect.poll(() => spacing(page).catch(() => "")).toBe("7px");
  await expect(listed("new.svg")).toBeVisible();
  await expect(listed("old.svg")).toHaveCount(0);
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(page.getByText("Left while away").first()).toBeVisible();

  await drop();
  await edit("index.html", (html) => html.replaceAll("Before", "While away"));
  await back();
  await expect(headline(page)).toHaveText("While away");
});

test("an edit made while the tab was disconnected reaches the picture", async ({
  page,
  request,
}) => {
  const { drop, back } = await openProject(page, request, "Before");
  await expect(headline(page)).toHaveCount(1);
  await drop();
  await page.locator('[data-clip="headline"]').first().click();
  const saved = page.waitForResponse((response) =>
    response.url().includes("/commands"),
  );
  await page.keyboard.press("Backspace");
  expect((await saved).ok()).toBe(true);
  await back();
  await expect(headline(page)).toHaveCount(0);
});

test("a missing file found while the tab was disconnected reaches the picture", async ({
  page,
  request,
}) => {
  const { project, drop, back, edit } = await openProject(
    page,
    request,
    "Before",
  );
  await edit("index.html", (html) =>
    html.replace(
      "</main>",
      '<img id="logo" class="clip" src="assets/logo.svg" data-start="0" data-duration="60" data-track-index="5" /></main>',
    ),
  );
  const row = page.locator('[data-path="assets/logo.svg"]');
  await expect(row).toContainText("Offline");
  const width = () =>
    page
      .frameLocator("iframe[data-live]")
      .locator("#logo")
      .evaluate((logo: HTMLImageElement) => logo.naturalWidth)
      .catch(() => null);
  await expect.poll(width).toBe(0);

  await drop();
  const chooser = page.waitForEvent("filechooser");
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Find missing file…" }).click();
  await (
    await chooser
  ).setFiles({
    name: "found.svg",
    mimeType: "image/svg+xml",
    buffer: Buffer.from(svg),
  });
  await expect(row).not.toContainText("Offline");
  expect(await readFile(join(project.path, "assets/logo.svg"), "utf8")).toBe(
    svg,
  );
  await back();
  await expect.poll(width).toBe(9);
});

test("a tab that reconnects while playing reads the timeline and picture only if they changed", async ({
  page,
  request,
}) => {
  const { drop, back, edit } = await openProject(page, request, "Before");
  await expect(headline(page)).toHaveText("Before");
  const play = page.getByRole("button", { name: "Play", exact: true });
  await play.click();
  await expect(play).toHaveAttribute("aria-pressed", "true");
  await drop();
  const reads: string[] = [];
  page.on("request", (sent) => reads.push(new URL(sent.url()).pathname));
  const compared = page.waitForResponse((response) =>
    response.url().includes("/timeline/revision"),
  );
  const listed = page.waitForResponse((response) =>
    response.url().includes("mediaComposition="),
  );
  await back();
  await compared;
  await listed;
  // An outside edit is read after 100 ms, so one second is enough for any to start.
  await page.waitForTimeout(1_000);
  expect(
    reads.filter((path) => /\/timeline$|preview|\/history$/.test(path)),
  ).toEqual([]);
  await expect(play).toHaveAttribute("aria-pressed", "true");

  await drop();
  await edit("index.html", (html) => html.replaceAll("Before", "While away"));
  await back();
  await expect(headline(page)).toHaveText("While away");
  await expect(play).toHaveAttribute("aria-pressed", "true");
});
