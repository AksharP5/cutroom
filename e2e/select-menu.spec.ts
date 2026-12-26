import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "./fixtures";
import { ProjectSchema, SourceSchema } from "../src/shared/project";
import { menuRow } from "./menus";

test("the quality listbox opens from the keyboard, navigates, selects and returns focus", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Menu keys", duration: 1 },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  const trigger = dialog.getByRole("combobox", {
    name: "Quality",
    exact: true,
  });
  const list = dialog.getByRole("listbox", {
    name: "Quality options",
    exact: true,
  });
  await trigger.focus();
  for (const key of ["Enter", "Space", "ArrowDown"]) {
    await trigger.press(key);
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    // Opened by a key, the list is there at once instead of fading in.
    expect(
      await list.evaluate((element) => element.getAnimations().length),
    ).toBe(0);
    await expect(
      list.getByRole("option", { name: "Standard", exact: true }),
    ).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(list).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(dialog).toBeVisible();
  }
  await trigger.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(
    list.getByRole("option", { name: "High", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(
    list.getByRole("option", { name: "Draft", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  await expect(trigger).toHaveText("High");
  await expect(trigger).toBeFocused();
  // A held press, so the trigger is scaled by it when the menu measures.
  await trigger.click({ delay: 150 });
  // Opened by the pointer under its trigger, it grows from the trigger's edge, even though the
  // press is shrinking the trigger as the menu measures it.
  expect(await list.evaluate((element) => element.style.transformOrigin)).toBe(
    "left top",
  );
  await page.keyboard.press("Home");
  await expect(
    list.getByRole("option", { name: "Draft", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("End");
  await expect(
    list.getByRole("option", { name: "High", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("s");
  await expect(
    list.getByRole("option", { name: "Standard", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(trigger).toHaveText("Standard");
  await trigger.click();
  await list.getByRole("option", { name: "Draft", exact: true }).click();
  await expect(trigger).toHaveText("Draft");
  await expect(trigger).toBeFocused();
  await trigger.press("Space");
  await page.keyboard.press("Tab");
  await expect(list).toBeHidden();
  // Tab leaves the menu for the next field, the Size menu.
  await expect(
    dialog.getByRole("combobox", { name: "Size", exact: true }),
  ).toBeFocused();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await trigger.click();
  const motion = await list.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      scale: style.getPropertyValue("--modal-scale"),
      durations: style.transitionDuration,
    };
  });
  expect(motion.scale.trim()).toBe("1");
  expect(
    motion.durations
      .split(",")
      .every((duration) => parseFloat(duration) <= 0.1),
  ).toBe(true);
});

test("chat history, footage and viewer pickers support mouse and keyboard selection", async ({
  page,
  request,
}) => {
  await page.route("**/api/cutroom/agents/capabilities?**", (route) =>
    route.fulfill({
      json: {
        provider:
          new URL(route.request().url()).searchParams.get("provider") ??
          "codex",
        available: true,
        skills: [],
        mcpServers: [],
        models: [
          { id: "model-a", name: "Model A" },
          { id: "model-b", name: "Model B" },
        ],
      },
    }),
  );
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Shared menus", duration: 1 },
      })
    ).json(),
  );
  for (const title of ["First chat", "Second chat"]) {
    const response = await request.post("/api/cutroom/agents/sessions", {
      data: { projectId: project.id, provider: "codex", title },
    });
    expect(response.status()).toBe(201);
  }
  await mkdir(join(project.path, "assets"), { recursive: true });
  for (const name of ["first", "second"])
    await promisify(execFile)("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=16000:cl=mono",
      "-t",
      "1",
      join(project.path, `assets/${name}.wav`),
    ]);
  const source = SourceSchema.parse(
    await (
      await request.get(`/api/cutroom/projects/${project.id}/source`)
    ).json(),
  );
  const response = await request.put(
    `/api/cutroom/projects/${project.id}/source`,
    {
      data: {
        path: "index.html",
        expectedVersion: source.version,
        content: source.content.replace(
          "</main>",
          '<audio id="first" src="assets/first.wav" data-start="0" data-duration="0.5" data-track-index="3"></audio><audio id="second" src="assets/second.wav" data-start="0.5" data-duration="0.5" data-track-index="3"></audio></main>',
        ),
      },
    },
  );
  expect(response.ok()).toBe(true);
  await page.goto(`/#project/${project.id}`);
  const chatTitle = page.getByRole("button", { name: /^Chats,/ });
  const chats = page.getByRole("menu", { name: "Chats" });
  await chatTitle.click();
  await chats
    .getByRole("menuitemradio", { name: "First chat", exact: true })
    .click();
  await expect(chatTitle).toHaveText("First chat");
  await expect(chatTitle).toBeFocused();
  await chatTitle.press("Enter");
  await expect(chats).toBeVisible();
  await page.keyboard.press("s");
  await expect(
    chats.getByRole("menuitemradio", { name: "Second chat", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(chatTitle).toHaveText("Second chat");
  await expect(chatTitle).toBeFocused();

  await page.getByRole("button", { name: "Script", exact: true }).click();
  const footage = page.getByLabel("Footage", { exact: true });
  await footage.click();
  await page.getByRole("option", { name: "second.wav", exact: true }).click();
  await expect(footage).toHaveText("second.wav");
  await footage.press("ArrowDown");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  await expect(footage).toHaveText("first.wav");
  await expect(footage).toBeFocused();
  const zoom = page.locator(".shell-fit");
  await (await menuRow(page, "Viewer", "100%")).click();
  await expect(zoom).toHaveText("100%");
  await zoom.press("Enter");
  await expect(
    page.getByRole("menuitemradio", { name: "Fit", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(zoom).toHaveText("Fit");
  await expect(zoom).toBeFocused();
});

test("wells and secondary buttons sit borderless at rest, show edges under high contrast, and ring on Tab", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Control wells", duration: 1 },
      })
    ).json(),
  );
  await page.goto("/");
  const openFolder = page.getByRole("button", {
    name: "Open folder",
    exact: true,
  });
  await expect(openFolder).toHaveCSS("border-top-width", "0px");
  await expect(openFolder).toHaveCSS(
    "box-shadow",
    "rgba(255, 255, 255, 0) 0px 0px 0px 1px inset",
  );
  await openFolder.hover();
  await expect(openFolder).toHaveCSS(
    "box-shadow",
    "rgba(255, 255, 255, 0.2) 0px 0px 0px 1px inset",
  );
  await openFolder.focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(openFolder).toBeFocused();
  await expect(openFolder).toHaveCSS("outline-width", "2px");
  await expect(openFolder).toHaveCSS("outline-color", "rgb(237, 237, 237)");

  await page.goto(`/#project/${project.id}`);
  // Keep the stronger focus ring for people who request extra contrast.
  const composer = page.locator(".composer");
  const composerInput = composer.locator("textarea");
  await composerInput.hover();
  await expect(composerInput).toHaveCSS("box-shadow", "none");
  await composerInput.focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(composerInput).toBeFocused();
  await expect(composerInput).toHaveCSS("outline-style", "none");
  await expect(composer).toHaveCSS("outline-style", "none");
  await expect(composer).toHaveCSS("border-color", "rgba(255, 255, 255, 0.2)");
  await page.emulateMedia({ contrast: "more" });
  await expect(composer).toHaveCSS("outline-width", "2px");
  await expect(composer).toHaveCSS("outline-color", "rgb(237, 237, 237)");
  await expect(composerInput).toHaveCSS("box-shadow", "none");
  await page.emulateMedia({ contrast: "no-preference" });

  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  const file = dialog.getByLabel("File name", { exact: true });
  const fileWell = dialog.locator(".export-filename-well");
  const quality = dialog.getByRole("combobox", {
    name: "Quality",
    exact: true,
  });
  await expect(file).toHaveCSS("border-top-width", "0px");
  await expect(fileWell).toHaveCSS("border-top-width", "0px");
  await expect(quality).toHaveCSS("border-top-width", "0px");
  await expect(file).toBeFocused();
  await expect(fileWell).toHaveCSS(
    "box-shadow",
    "rgb(134, 134, 134) 0px 0px 0px 1px inset",
  );
  await file.blur();
  await expect(fileWell).toHaveCSS(
    "box-shadow",
    "rgba(255, 255, 255, 0) 0px 0px 0px 1px inset",
  );
  await expect(quality).toHaveCSS(
    "box-shadow",
    "rgba(255, 255, 255, 0) 0px 0px 0px 1px inset",
  );
  await file.hover();
  await expect(fileWell).toHaveCSS(
    "box-shadow",
    "rgba(255, 255, 255, 0.2) 0px 0px 0px 1px inset",
  );
  await quality.hover();
  await expect(quality).toHaveCSS(
    "box-shadow",
    "rgba(255, 255, 255, 0.2) 0px 0px 0px 1px inset",
  );
  await page.mouse.move(0, 0);
  await page.emulateMedia({ contrast: "more" });
  await expect(fileWell).toHaveCSS(
    "box-shadow",
    "rgba(255, 255, 255, 0.2) 0px 0px 0px 1px inset",
  );
  await expect(quality).toHaveCSS(
    "box-shadow",
    "rgba(255, 255, 255, 0.2) 0px 0px 0px 1px inset",
  );
});

test("export dialog stays steady while GPU capability resolves and reuses the cached result", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Steady export", duration: 1 },
      })
    ).json(),
  );
  let gpuRequests = 0;
  let releaseGpu!: () => void;
  const gpuGate = new Promise<void>((resolve) => {
    releaseGpu = resolve;
  });
  await page.route("**/api/export-gpu", async (route) => {
    gpuRequests++;
    await gpuGate;
    await route.fulfill({ json: { available: true } });
  });

  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  const submit = dialog.getByRole("button", {
    name: "Export MP4",
    exact: true,
  });
  await expect(submit).toBeVisible();
  await expect(
    dialog.getByRole("combobox", { name: "Size", exact: true }),
  ).toBeVisible();
  await expect(
    dialog.getByRole("checkbox", { name: "Encode on the GPU", exact: true }),
  ).toHaveCount(0);
  // Wait for the modal's open scale transition to settle before measuring geometry.
  await expect
    .poll(() => dialog.evaluate((el) => el.getAnimations().length))
    .toBe(0);

  const beforeDialog = (await dialog.boundingBox())!;
  const beforeSubmit = (await submit.boundingBox())!;

  releaseGpu();
  await expect(
    dialog.getByRole("checkbox", { name: "Encode on the GPU", exact: true }),
  ).toBeVisible();

  const afterDialog = (await dialog.boundingBox())!;
  const afterSubmit = (await submit.boundingBox())!;
  expect(afterDialog.height).toBe(beforeDialog.height);
  expect(afterDialog.y).toBe(beforeDialog.y);
  expect(afterSubmit.y).toBe(beforeSubmit.y);
  expect(gpuRequests).toBe(1);

  // Reopening Export reuses the cached GPU capability without another fetch.
  await dialog
    .getByRole("button", { name: "Close dialog", exact: true })
    .click();
  await expect(dialog).toBeHidden();
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await expect(
    dialog.getByRole("checkbox", { name: "Encode on the GPU", exact: true }),
  ).toBeVisible();
  expect(gpuRequests).toBe(1);
});

test("export dialog stays steady when GPU is unavailable and omits the slot on reopen", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Steady export no GPU", duration: 1 },
      })
    ).json(),
  );
  let gpuRequests = 0;
  let releaseGpu!: () => void;
  const gpuGate = new Promise<void>((resolve) => {
    releaseGpu = resolve;
  });
  await page.route("**/api/export-gpu", async (route) => {
    gpuRequests++;
    await gpuGate;
    await route.fulfill({ json: { available: false } });
  });

  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  const submit = dialog.getByRole("button", {
    name: "Export MP4",
    exact: true,
  });
  await expect(submit).toBeVisible();
  await expect(
    dialog.getByRole("combobox", { name: "Size", exact: true }),
  ).toBeVisible();
  await expect
    .poll(() => dialog.evaluate((el) => el.getAnimations().length))
    .toBe(0);

  const beforeDialog = (await dialog.boundingBox())!;
  const beforeSubmit = (await submit.boundingBox())!;

  const gpuResponse = page.waitForResponse("**/api/export-gpu");
  releaseGpu();
  await gpuResponse;
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );

  const afterDialog = (await dialog.boundingBox())!;
  const afterSubmit = (await submit.boundingBox())!;
  expect(afterDialog.height).toBe(beforeDialog.height);
  expect(afterDialog.y).toBe(beforeDialog.y);
  expect(afterSubmit.y).toBe(beforeSubmit.y);
  expect(gpuRequests).toBe(1);

  // Reopening Export omits the reserved slot cleanly once unavailable is cached.
  await dialog
    .getByRole("button", { name: "Close dialog", exact: true })
    .click();
  await expect(dialog).toBeHidden();
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await expect(submit).toBeVisible();
  await expect(dialog.locator(".export-check-slot")).toHaveCount(0);
  expect(gpuRequests).toBe(1);
});
