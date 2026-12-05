import { expect, test } from "./fixtures";
import { ProjectSchema } from "../src/shared/project";
import { hint, keymap } from "../src/client/keymap";
import { menuRow } from "./menus";
import { seekFrame } from "./position-helpers";

test("tool icons are named by their key, and the tooltip waits once then follows the pointer", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Icon tools" },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  // The timeline's tools are in the bar, Draw and Comment in the composer, and Zoom and
  // highlight in the viewer's menu; one is armed at a time, and an armed picture tool shows in
  // the bar too, so it is never armed out of sight.
  const tools = page.getByRole("toolbar", { name: "Transport", exact: true });
  const name = (action: keyof typeof keymap) =>
    `${keymap[action].label} ${keymap[action].keys[0]}`;
  const noteTool = (action: "cutroomDraw" | "cutroomComment") =>
    page.getByRole("button", { name: keymap[action].label, exact: true });
  // The composer shows before the editor takes its keys; the bar shows with the editor.
  await expect(tools).toBeVisible();
  for (const action of ["cutroomDraw", "cutroomComment"] as const) {
    const button = noteTool(action);
    await expect(button).toHaveAttribute(
      "aria-keyshortcuts",
      keymap[action].keys[0]!,
    );
    await expect(button).toHaveAttribute("title", hint(action));
    await page.keyboard.press(keymap[action].keys[0]!);
    await expect(button).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator('.edit-tool[aria-pressed="true"]')).toHaveCount(
      1,
    );
    await expect(
      tools.getByRole("button", { name: name(action), exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
  }
  await page.keyboard.press(keymap.cutroomRegion.keys[0]!);
  await expect(
    tools.getByRole("button", { name: name("cutroomComment"), exact: true }),
  ).toHaveCount(0);
  // The bar's armed picture tool puts it down again.
  const region = tools.getByRole("button", {
    name: name("cutroomRegion"),
    exact: true,
  });
  await region.click();
  await expect(region).toHaveCount(0);
  await expect(
    tools.getByRole("button", { name: name("editPointer"), exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press(keymap.cutroomRegion.keys[0]!);
  await expect(noteTool("cutroomComment")).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  await expect(
    await menuRow(page, "Viewer", keymap.cutroomRegion.label),
  ).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Escape");
  for (const action of ["editTrim", "editBlade", "editPointer"] as const) {
    const tool = page.getByRole("button", { name: name(action), exact: true });
    await expect(tool).toBeVisible();
    await page.keyboard.press(keymap[action].keys[0]);
    await expect(tool).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator('.edit-tool[aria-pressed="true"]')).toHaveCount(
      1,
    );
  }
  // Each group of tools has its own tooltip; found through a button, so the test holds wherever
  // the group sits.
  const button = (label: string) =>
    page.getByRole("button", { name: label, exact: true });
  const tipOf = (label: string) =>
    page.locator(`.edit-tool-group:has([aria-label="${label}"]) .edit-tooltip`);
  // Times, in the page, the next opening of a button's tooltip from the pointer arriving on it.
  // A timer never fires early, so a slow machine can only make the wait look longer.
  const timeNextOpen = (label: string) =>
    page.evaluate((label) => {
      const target = document.querySelector(`[aria-label="${label}"]`)!;
      const tip = target
        .closest(".edit-tool-group")!
        .querySelector<HTMLElement>(".edit-tooltip")!;
      delete tip.dataset.waited;
      target.addEventListener(
        "pointerenter",
        () => {
          const entered = performance.now();
          tip.addEventListener(
            "toggle",
            () => (tip.dataset.waited = String(performance.now() - entered)),
            { once: true },
          );
        },
        { once: true },
      );
    }, label);
  const waited = async (label: string) => {
    await expect(tipOf(label)).toHaveAttribute("data-waited");
    return Number(await tipOf(label).getAttribute("data-waited"));
  };

  // A pointer passing over the tools shows nothing: the first tooltip waits 500 ms.
  const trim = name("editTrim");
  const tooltip = tipOf(trim);
  await timeNextOpen(trim);
  await button(trim).hover();
  expect(await waited(trim)).toBeGreaterThan(495);
  await expect(tooltip).toHaveText(
    keymap.editTrim.label + keymap.editTrim.keys[0],
  );
  await expect(tooltip).toBeVisible();
  // Once one is up, a neighbour's shows at once, well inside the first delay.
  await button(name("editBlade")).hover();
  await expect(tooltip).toHaveText(
    keymap.editBlade.label + keymap.editBlade.keys[0],
    { timeout: 150 },
  );
  const [tip, blade] = await Promise.all([
    tooltip.boundingBox(),
    button(name("editBlade")).boundingBox(),
  ]);
  expect(tip!.y).toBeGreaterThan(blade!.y + blade!.height);
  // Leaving and coming straight back opens at once.
  const bladeName = name("editBlade");
  await timeNextOpen(bladeName);
  await page.mouse.move(600, 500);
  await page.mouse.move(
    blade!.x + blade!.width / 2,
    blade!.y + blade!.height / 2,
  );
  expect(await waited(bladeName)).toBeLessThan(100);
  await page.mouse.move(600, 500);
  await expect(tipOf(bladeName)).toBeHidden();
  const snapping = tools.getByRole("button", { name: "Snapping", exact: true });
  await expect(snapping).toHaveAttribute("title", "Snapping (Alt+C)");
  await expect(snapping).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Alt+c");
  await expect(snapping).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Alt+c");
  await expect(snapping).toHaveAttribute("aria-pressed", "true");
});

test("the viewer adds up keyboard moves and confirms a successful copy", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Keyboard readouts" },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  await seekFrame(page, 30);
  const activeHud = page.locator(".viewer-hud[data-visible]");
  for (let i = 0; i < 3; i++) await page.keyboard.press("Shift+ArrowRight");
  await expect(activeHud).toHaveText("+3s", { useInnerText: true });
  await page.keyboard.press("ArrowRight");
  await expect(activeHud).toHaveCount(0);
  await page.keyboard.press("ArrowRight");
  await expect(activeHud).toHaveText("+2f", { useInnerText: true });
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect(activeHud).toHaveText("+4f", { useInnerText: true });
  await expect(activeHud).toHaveCount(0);

  for (const key of ["ArrowUp", "ArrowDown", "i", "o"]) {
    await page.keyboard.press(key);
    await expect(activeHud).toHaveCount(0);
  }

  await page.keyboard.press("Control+a");
  const timeline = page.getByRole("region", { name: "Timeline" });
  await expect(timeline.locator("[data-clip].selected")).toHaveCount(3);
  await page.keyboard.press("Control+c");
  await expect(activeHud).toHaveText("Copied 3 clips", { useInnerText: true });
  await expect(activeHud).toHaveCount(0);

  // A refused key shows in --danger without a trailing period, persists past 1.5 s,
  // and swaps cleanly when the next key produces another HUD reading.
  await page.keyboard.press("Escape");
  await page.keyboard.press("Alt+\\");
  const refusalHud = page.locator(".viewer-hud[data-visible][data-refusal]");
  await expect(refusalHud).toHaveText(
    "Nothing to join. Select a cut between two pieces of a clip, or put the playhead on it",
    { useInnerText: true },
  );
  await expect(page.locator(".toast")).toHaveCount(0);
  const colors = await refusalHud.evaluate((el) => {
    const probe = document.createElement("span");
    probe.style.color = "var(--danger)";
    document.body.append(probe);
    const danger = getComputedStyle(probe).color;
    probe.remove();
    return { actual: getComputedStyle(el).color, danger };
  });
  expect(colors.actual).toBe(colors.danger);
  await page.waitForTimeout(1500);
  await expect(refusalHud).toHaveCount(1);
  await page.keyboard.press("Shift+ArrowLeft");
  await expect(refusalHud).toHaveCount(0);
  await expect(activeHud).toHaveText("-1s", { useInnerText: true });
});
