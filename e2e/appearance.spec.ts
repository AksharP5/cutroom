import { z } from "zod";
import { keymap } from "../src/client/keymap";
import type { DesktopUpdateState } from "../src/desktop/updater";
import { expect, test } from "./fixtures";
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { menuRow } from "./menus";

const viewports = [
  { width: 956, height: 1050 },
  { width: 1440, height: 900 },
  { width: 1720, height: 1050 },
];

async function openWorkspace(page: Page, request: APIRequestContext) {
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
        data: { name: "Room to create" },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  await expect(
    page.frameLocator("iframe[data-live]").locator("#headline"),
  ).toHaveText(project.name);
  await page.evaluate(() => document.fonts.ready);
}

async function expectOnScreen(locator: Locator, page: Page) {
  await expect(locator).toBeVisible();
  const bounds = await locator.boundingBox();
  const viewport = page.viewportSize();
  if (!bounds || !viewport) throw new Error("Visible control has no bounds.");
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.y).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width + 1);
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(viewport.height + 1);
}

async function expectReadable(locator: Locator) {
  const contrast = await locator.evaluate((element) => {
    const channels = (color: string) => {
      const values = color.match(/[\d.]+/g)?.map(Number);
      if (!values || values.length < 3)
        throw new Error(`Cannot read computed color ${color}.`);
      return values;
    };
    const luminance = (color: string) =>
      channels(color)
        .slice(0, 3)
        .map((channel) => {
          const value = channel / 255;
          return value <= 0.04045
            ? value / 12.92
            : ((value + 0.055) / 1.055) ** 2.4;
        })
        .reduce(
          (sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index],
          0,
        );
    let background: Element | null = element;
    while (background) {
      const color = getComputedStyle(background).backgroundColor;
      if ((channels(color)[3] ?? 1) === 1) {
        const foreground = luminance(getComputedStyle(element).color);
        const behind = luminance(color);
        return (
          (Math.max(foreground, behind) + 0.05) /
          (Math.min(foreground, behind) + 0.05)
        );
      }
      background = background.parentElement;
    }
    throw new Error("The control has no opaque background.");
  });
  expect(contrast).toBeGreaterThanOrEqual(4.5);
}

for (const viewport of viewports) {
  test(`workspace keeps the preview and controls usable at ${viewport.width}×${viewport.height}`, async ({
    page,
    request,
  }, testInfo) => {
    await page.setViewportSize(viewport);
    await openWorkspace(page, request);

    const preview = page.locator("iframe[data-live]");
    await expectOnScreen(preview, page);
    const bounds = await preview.boundingBox();
    expect(bounds?.width).toBeGreaterThanOrEqual(320);
    expect(bounds?.height).toBeGreaterThanOrEqual(180);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(viewport.width);

    for (const control of [
      page.getByRole("button", { name: "Agent", exact: true }),
      page.getByRole("button", { name: "Review", exact: true }),
      page.getByRole("button", { name: "Script", exact: true }),
      page.getByRole("button", {
        name: `${keymap.editPointer.label} ${keymap.editPointer.keys[0]}`,
        exact: true,
      }),
      // Draw and Comment sit in the composer.
      ...(["cutroomDraw", "cutroomComment"] as const).map((action) =>
        page.getByRole("button", { name: keymap[action].label, exact: true }),
      ),
      page.locator(".project-switcher"),
      page.getByRole("button", { name: "More", exact: true }),
      page.getByRole("button", { name: "Inspector", exact: true }),
      page.getByRole("button", { name: "Export", exact: true }),
      page.getByRole("button", { name: "Import media", exact: true }),
      page.getByRole("button", { name: "Play", exact: true }),
      page.getByRole("button", { name: /^Model:/ }),
      page.getByLabel("Message your agent", { exact: true }),
    ]) {
      await expectOnScreen(control, page);
    }
    await page.getByRole("button", { name: "Review", exact: true }).click();
    await expectOnScreen(
      page.getByRole("region", { name: "Review notes" }),
      page,
    );
    await page.getByRole("button", { name: "Script", exact: true }).click();
    await expectOnScreen(
      page.getByRole("region", { name: "Script editor" }),
      page,
    );
    await page.getByRole("button", { name: "Agent", exact: true }).click();
    const ongoingAnimations = () =>
      page.evaluate(() =>
        document
          .getAnimations()
          .filter(
            (animation) =>
              animation.playState === "running" &&
              animation.effect?.getTiming().iterations === Infinity,
          )
          .map((animation) => {
            const effect = animation.effect;
            return {
              id: animation.id,
              target:
                effect instanceof KeyframeEffect &&
                effect.target instanceof Element
                  ? effect.target.outerHTML.slice(0, 250)
                  : "unknown",
            };
          }),
      );
    await expect.poll(ongoingAnimations).toEqual([]);
    const composer = page.getByLabel("Message your agent", { exact: true });
    await composer.fill("A clear message on the dark workspace.");
    await expectReadable(composer);
    await expectReadable(
      page.getByRole("button", { name: "Play", exact: true }),
    );
    await expectReadable(page.getByRole("button", { name: /^Current time/ }));
    await expect(page.getByRole("button", { name: /theme/i })).toHaveCount(0);
    await page.screenshot({
      path: testInfo.outputPath(`workspace-${viewport.width}.png`),
      fullPage: true,
    });
    await (await menuRow(page, "Project", "Settings")).click();
    const dialog = page.getByRole("dialog", {
      name: "Settings",
      exact: true,
    });
    await expectOnScreen(dialog, page);
    const dialogBounds = await dialog.boundingBox();
    if (!dialogBounds) throw new Error("The settings dialog has no bounds.");
    expect(
      Math.abs(dialogBounds.x + dialogBounds.width / 2 - viewport.width / 2),
    ).toBeLessThanOrEqual(2);
    expect(
      Math.abs(dialogBounds.y + dialogBounds.height / 2 - viewport.height / 2),
    ).toBeLessThanOrEqual(2);
    await page.screenshot({
      path: testInfo.outputPath(`settings-${viewport.width}.png`),
      fullPage: true,
    });
    await page
      .getByRole("button", { name: "Close dialog", exact: true })
      .click();
  });
}

test("an agent draft survives workspace tabs and resizing", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openWorkspace(page, request);
  const agentDraft = "Keep this unsent editing request.";
  const composer = page.getByLabel("Message your agent", { exact: true });
  await composer.fill(agentDraft);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await page.setViewportSize({ width: 956, height: 1050 });
  await page.getByRole("button", { name: "Agent", exact: true }).click();
  await expect(composer).toHaveValue(agentDraft);
  await expectOnScreen(composer, page);
  await page.setViewportSize({ width: 1720, height: 1050 });
  await expect(composer).toHaveValue(agentDraft);
});

test("Settings explains a failed download and lets you retry and restart in place", async ({
  page,
  request,
}) => {
  const error =
    "The download stopped before it finished. Check your connection, then choose Check now to try again.";
  await page.addInitScript((error) => {
    let state: DesktopUpdateState = {
      supported: true,
      enabled: false,
      currentVersion: "0.2.0",
      status: "error",
      checked: false,
      availableVersion: "0.2.1",
      error,
      lastRolledBackVersion: null,
      switchError: null,
    };
    let busy = true;
    let notify: (state: DesktopUpdateState) => void;
    Object.assign(window, {
      cutroomDesktop: {
        updates: {
          getState: async () => state,
          subscribe: (listener: typeof notify) => {
            notify = listener;
            return () => {};
          },
          checkNow: async () => {
            state = { ...state, status: "downloading", error: null };
            notify(state);
            state = {
              ...state,
              download: { received: 15_000_000, total: 60_000_000 },
            };
            await new Promise((done) =>
              window.addEventListener("downloaded", done, { once: true }),
            );
            state = { ...state, status: "preparing", download: undefined };
            notify(state);
            await new Promise((done) =>
              window.addEventListener("prepared", done, { once: true }),
            );
            return { ...state, status: "ready", checked: true };
          },
          restartToUpdate: async () => {
            if (!busy) return { ok: true };
            busy = false;
            return {
              ok: false,
              reason: "Wait for an export to finish before updating.",
              waiting: true,
            };
          },
        },
      },
    });
  }, error);
  await openWorkspace(page, request);
  await (await menuRow(page, "Project", "Settings")).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toContainText("Couldn't download 0.2.1");
  await expect(dialog).toContainText(error);
  const check = dialog.getByRole("button", { name: "Check now" });
  await check.click();
  await expect(dialog).not.toContainText(error);
  const progress = dialog.getByRole("progressbar", { name: "Update download" });
  await expect(progress).toContainText("25%");
  await expect(check).toBeDisabled();
  await page.evaluate(() => window.dispatchEvent(new Event("downloaded")));
  await expect(dialog).toContainText("Preparing 0.2.1");
  await expect(progress).toHaveCount(0);
  await expect(check).toBeDisabled();
  await page.evaluate(() => window.dispatchEvent(new Event("prepared")));
  await expect(dialog).toContainText("0.2.1 ready");
  const restart = dialog.getByRole("button", { name: "Restart to update" });
  await expect(restart).toBeFocused();
  await restart.click();
  await expect(dialog).toContainText(
    "Wait for an export to finish before updating.",
  );
  // The server is now idle. The warning clears without another click or an automatic restart.
  await expect(dialog).not.toContainText("Wait for an export");
  await expect(restart).toBeEnabled();
  await restart.click();
  await expect(
    dialog.getByRole("button", { name: "Restarting…" }),
  ).toBeDisabled();
  // The editor can still block the close to protect an unsaved edit.
  await page.evaluate(() => {
    const closing = new Event("beforeunload", { cancelable: true });
    closing.preventDefault();
    window.dispatchEvent(closing);
  });
  await expect(restart).toBeEnabled();
});

test("Settings copies both named folder paths and keeps the external agent command", async ({
  context,
  page,
  request,
}) => {
  const status = z
    .object({
      projectsDir: z.string(),
      dataDir: z.string(),
      mcpCommand: z.string(),
      version: z.string(),
    })
    .parse(await (await request.get("/api/cutroom/status")).json());
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("button", { name: "Copy projects path" }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    status.projectsDir,
  );
  await dialog
    .getByRole("button", { name: "Copy application data path" })
    .press("Enter");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    status.dataDir,
  );
  const command = dialog.getByRole("button", { name: "Copy command" });
  const width = (await command.boundingBox())?.width;
  await command.click();
  const copied = dialog.getByRole("button", { name: "Copied", exact: true });
  await expect(copied).toBeVisible();
  expect((await copied.boundingBox())?.width).toBe(width);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    status.mcpCommand,
  );
  await expect(dialog.getByText(`Cutroom ${status.version}`)).toBeVisible();
});

test("Playback settings start with scrub sound off and remember each choice", async ({
  page,
}) => {
  const settings = page.getByRole("button", { name: "Settings", exact: true });
  const gpu = page.getByRole("checkbox", { name: "Draw footage on the GPU" });
  const hold = page.getByRole("checkbox", {
    name: "Hold L or J for a momentary speed",
  });
  const scrub = page.getByRole("checkbox", {
    name: "Scrub sound while dragging",
  });

  await page.goto("/");
  await settings.click();
  await expect(gpu).toBeChecked();
  await expect(hold).toBeChecked();
  await expect(scrub).not.toBeChecked();
  await gpu.uncheck();
  await hold.uncheck();
  await scrub.check();

  await page.reload();
  await settings.click();
  await expect(gpu).not.toBeChecked();
  await expect(hold).not.toBeChecked();
  await expect(scrub).toBeChecked();
  await gpu.check();
  await hold.check();
  await scrub.uncheck();

  await page.reload();
  await settings.click();
  await expect(gpu).toBeChecked();
  await expect(hold).toBeChecked();
  await expect(scrub).not.toBeChecked();
});
