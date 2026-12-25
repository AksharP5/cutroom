import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { menuRow, readRow } from "./menus";

test("a notice stays readable beside the open code panel and covers no control or the picture", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Header notice" },
      })
    ).json(),
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/#project/${project.id}`);
  await (await menuRow(page, "Project", "Code")).click();
  expect(await readRow(page, "Project", "Code")).toMatchObject({
    checked: true,
  });
  // Insert with nothing loaded says why in a notice.
  await page.keyboard.press("F9");
  const notice = page.locator(".shell-notice .toast");
  await expect(notice).toContainText("Open a file from Media to place it.");

  const layout = await notice.evaluate((toast) => {
    const box = toast.getBoundingClientRect();
    const text = toast.querySelector("span")!;
    const meets = (other: DOMRect) =>
      other.width > 0 &&
      other.left < box.right &&
      other.right > box.left &&
      other.top < box.bottom &&
      other.bottom > box.top;
    const covered = [
      ...document.querySelectorAll<HTMLElement>(
        ".shell-head button, .shell-head-left button, .shell-bar button, .shell-bar [role=combobox]",
      ),
    ]
      .filter((control) => !toast.contains(control))
      .filter((control) => meets(control.getBoundingClientRect()))
      .map(
        (control) => control.getAttribute("aria-label") ?? control.textContent,
      );
    const picture = document.querySelector(".edit-picture")!;
    return {
      text: text.getBoundingClientRect().width,
      covered,
      onPicture: meets(picture.getBoundingClientRect()),
    };
  });
  // Room for words, not a sliver with an ellipsis.
  expect(layout.text).toBeGreaterThan(120);
  expect(layout.covered).toEqual([]);
  expect(layout.onPicture).toBe(false);
});

test("a long project name uses the header's free room, and a notice stays clear of it", async ({
  page,
  request,
}) => {
  const name = "Space Q&A with the whole night crew, second cut for the client";
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", { data: { name } })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  await expect(
    page.getByRole("button", { name: "Export", exact: true }),
  ).toBeVisible();
  const switcher = page.locator(".project-switcher");
  const notice = page.locator(".shell-notice .toast");
  for (const [width, shown] of [
    [1720, 1],
    [1366, 1],
    [1024, 0.7],
  ] as const) {
    await page.setViewportSize({ width, height: 900 });
    for (const panel of ["open", "closed"]) {
      await expect
        .poll(
          () =>
            switcher
              .locator("span")
              .evaluate((text) => text.clientWidth / text.scrollWidth),
          `${width}px, side panel ${panel}`,
        )
        .toBeGreaterThanOrEqual(shown);
      await page.keyboard.press("F9");
      await expect(notice).toContainText("Open a file from Media to place it.");
      const gaps = await notice.evaluate((toast) => {
        const box = toast.getBoundingClientRect();
        const text = toast.querySelector("span")!;
        const last = [
          ...document.querySelectorAll(".shell-head-left button"),
        ].at(-1)!;
        const end = document.querySelector(".shell-head-end")!;
        return {
          before: box.left - last.getBoundingClientRect().right,
          after: end.getBoundingClientRect().left - box.right,
          cut: text.scrollHeight > text.clientHeight,
        };
      });
      expect(gaps.before, `${width}px, ${panel}`).toBeGreaterThan(0);
      expect(gaps.after, `${width}px, ${panel}`).toBeGreaterThan(0);
      expect(gaps.cut, `${width}px, ${panel}`).toBe(false);
      await page
        .getByRole("button", { name: "Left panel", exact: true })
        .click();
    }
  }
});

test("leaving fullscreen from the viewer's bar returns focus to the Fullscreen button", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Fullscreen focus" },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  const fullscreen = page.getByRole("button", {
    name: "Fullscreen",
    exact: true,
  });
  await fullscreen.click();
  const bar = page.locator(".edit-viewer > .fs-controls");
  await bar.getByRole("button", { name: "Play", exact: true }).focus();
  // The controls leave with fullscreen, so their focus would otherwise fall to the page.
  await page.evaluate(() => document.exitFullscreen());
  await expect(bar).toHaveCount(0);
  await expect(fullscreen).toBeFocused();
});

test("a menu button's second press closes its menu, and Down opens it from the keyboard", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Menu toggle" },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  const more = page.getByRole("button", { name: "More", exact: true });
  const menu = page.getByRole("menu", { name: "More" });
  await more.click();
  await expect(menu).toBeVisible();
  await more.click();
  await expect(menu).toHaveCount(0);
  await expect(more).toHaveAttribute("aria-expanded", "false");

  await more.focus();
  await page.keyboard.press("ArrowDown");
  await expect(menu).toBeVisible();
  await expect(menu.locator("button:not(:disabled)").first()).toBeFocused();
});

test("on a narrow stage the bar keeps Play centred, and nothing in it overlaps", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Narrow bar", duration: 1200 },
      })
    ).json(),
  );
  const bar = page.getByRole("toolbar", { name: "Transport", exact: true });
  await page.setViewportSize({ width: 1000, height: 900 });
  await page.goto(`/#project/${project.id}`);
  // Below 1304 the inspector is a drawer; open, it narrows the stage by its width.
  await page.getByRole("button", { name: "Inspector", exact: true }).click();
  await expect(
    page.getByRole("complementary", { name: "Inspector" }),
  ).toBeVisible();
  // A late time, so the clock is as wide as it gets in a 20 minute cut.
  await page.getByRole("button", { name: /^Current time/ }).click();
  await page.keyboard.type("153139");
  await page.keyboard.press("Enter");
  for (const width of [1000, 1100]) {
    await page.setViewportSize({ width, height: 900 });
    const layout = await bar.evaluate((toolbar) => {
      const whole = toolbar.getBoundingClientRect();
      const boxes = [...toolbar.querySelectorAll("button")]
        .map((button) => ({
          name: button.getAttribute("aria-label") ?? "",
          box: button.getBoundingClientRect(),
          clipped: button.scrollWidth > button.clientWidth,
        }))
        .filter(({ box }) => box.width > 0);
      const overlaps = boxes.flatMap((a, index) =>
        boxes
          .slice(index + 1)
          .filter(({ box }) => a.box.left < box.right && box.left < a.box.right)
          .map((b) => `${a.name} over ${b.name}`),
      );
      const play = toolbar
        .querySelector('[aria-label="Play"]')!
        .getBoundingClientRect();
      return {
        overlaps,
        // Each control whole: inside the bar and showing all of its text.
        cut: boxes
          .filter(
            ({ box, clipped }) =>
              clipped || box.left < whole.left || box.right > whole.right,
          )
          .map(({ name }) => name),
        // The drawer is passing, so play keeps the middle of the bar, not of the narrowed picture.
        offCentre: Math.abs(
          play.left + play.width / 2 - (whole.left + whole.width / 2),
        ),
      };
    });
    expect(layout.overlaps, `${width}px`).toEqual([]);
    expect(layout.cut, `${width}px`).toEqual([]);
    expect(layout.offCentre, `${width}px`).toBeLessThanOrEqual(1);
  }
});

test("a code panel dragged as wide as it goes leaves every bar control whole, and folded ones in More", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Wide code" },
      })
    ).json(),
  );
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Inspector", exact: true }).click();
  await (await menuRow(page, "Project", "Code")).click();
  const split = page.getByRole("separator", { name: "Resize code" });
  const grip = (await split.boundingBox())!;
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(1360, grip.y + grip.height / 2, { steps: 4 });
  await page.mouse.up();
  const bar = page.getByRole("toolbar", { name: "Transport", exact: true });
  const layout = await bar.evaluate((toolbar) => {
    const whole = toolbar.getBoundingClientRect();
    const boxes = [...toolbar.querySelectorAll("button")]
      .map((button) => ({
        name: button.getAttribute("aria-label") ?? button.textContent ?? "",
        box: button.getBoundingClientRect(),
      }))
      .filter(({ box }) => box.width > 0);
    return {
      overlaps: boxes.flatMap((a, index) =>
        boxes
          .slice(index + 1)
          .filter(({ box }) => a.box.left < box.right && box.left < a.box.right)
          .map((b) => `${a.name} over ${b.name}`),
      ),
      outside: boxes
        .filter(({ box }) => box.left < whole.left || box.right > whole.right)
        .map(({ name }) => name),
      shown: boxes.map(({ name }) => name),
    };
  });
  expect(layout.overlaps).toEqual([]);
  expect(layout.outside).toEqual([]);
  // What the bar has no room for is a row in More, and choosing it works as the button does.
  expect(layout.shown).not.toContain("Snapping");
  const snapping = await menuRow(page, "More", "Snapping");
  await expect(snapping).toBeVisible();
  await snapping.click();
  expect(await readRow(page, "More", "Snapping")).toMatchObject({
    checked: false,
  });
  await page.keyboard.press("Escape");
  if (!layout.shown.some((name) => name.startsWith("Blade"))) {
    await (await menuRow(page, "More", "Blade")).click();
    expect(await readRow(page, "More", "Blade")).toMatchObject({
      checked: true,
    });
  }
});

for (const [format, width, height] of [
  ["portrait", 1080, 1920],
  ["landscape", 1920, 1080],
] as const)
  test(`a ${format} picture stays below the header in every layout, fitted and zoomed`, async ({
    page,
    request,
  }) => {
    const project = ProjectSchema.parse(
      await (
        await request.post("/api/cutroom/projects", {
          data: { name: "Below the header", width, height },
        })
      ).json(),
    );
    const press = (name: string) =>
      page.getByRole("button", { name, exact: true }).click();
    /** The gap between the header and the first row the picture is drawn on. */
    const gap = async () => {
      const header = (await page.locator(".shell-head").boundingBox())!;
      const stage = (await page.locator(".edit-stage").boundingBox())!;
      const column = await page.screenshot({
        clip: {
          x: Math.round(stage.x + stage.width / 2),
          y: 0,
          width: 1,
          height: stage.y + stage.height,
        },
      });
      const first = await page.evaluate(async (png) => {
        const image = await createImageBitmap(
          await (await fetch(`data:image/png;base64,${png}`)).blob(),
        );
        const canvas = new OffscreenCanvas(1, image.height);
        const context = canvas.getContext("2d")!;
        context.drawImage(image, 0, 0);
        const { data } = context.getImageData(0, 0, 1, image.height);
        for (let row = 0; row < image.height; row++)
          if (data[row * 4]! > 200 && data[row * 4 + 1]! < 50) return row;
        return -1;
      }, column.toString("base64"));
      return first - (header.y + header.height);
    };
    for (const size of [
      { width: 1720, height: 1050 },
      { width: 1366, height: 768 },
      { width: 1100, height: 620 },
    ]) {
      await page.setViewportSize(size);
      await page.goto(`/#project/${project.id}`);
      const picture = page.locator(".edit-picture");
      await expect(picture).toBeVisible();
      // A red picture, so its rows are told apart from the window's.
      await page.addStyleTag({
        content:
          ".edit-picture::after { content: ''; position: absolute; inset: 0; z-index: 9; background: #f00; }",
      });
      const below = (when: string) =>
        expect
          .poll(gap, `${size.width} px wide, ${when}`)
          .toBeGreaterThanOrEqual(7);
      await below("side panel open");
      await press("Inspector");
      await below("inspector open");
      await press("Inspector");
      await press("Media above");
      await below("Media above");
      await press("Media above");
      await press("Left panel");
      await below("side panel closed");
      await press("Left panel");
      const stage = (await page.locator(".edit-stage").boundingBox())!;
      await page.mouse.move(
        stage.x + stage.width / 2,
        stage.y + stage.height / 2,
      );
      const fitted = (await picture.boundingBox())!.height;
      await page.keyboard.down("Control");
      await page.mouse.wheel(0, -80);
      await page.keyboard.up("Control");
      await expect
        .poll(async () => (await picture.boundingBox())!.height)
        .toBeGreaterThan(fitted * 1.2);
      await below("zoomed");
    }
  });
