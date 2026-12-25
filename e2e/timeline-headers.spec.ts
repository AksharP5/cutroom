import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { APIRequestContext } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import type { TimelineViewSettingsInput } from "../src/shared/timeline/view";
import { startMediaDrag } from "./media-drag";
import { expect, test } from "./fixtures";
import { menuRow } from "./menus";

test.use({
  launchOptions: [
    async ({ launchOptions }, use) =>
      use({
        ...launchOptions,
        args: [
          ...(launchOptions.args ?? []),
          "--use-fake-device-for-media-stream",
        ],
      }),
    { scope: "worker" },
  ],
});

async function createProject(
  request: APIRequestContext,
  settings: TimelineViewSettingsInput,
) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Timeline headers", duration: 20 },
      })
    ).json(),
  );
  await writeFile(
    join(project.path, "index.html"),
    `<main data-composition-id="main" data-duration="20" data-fps="30">${[
      0, 2, 4, 6,
    ]
      .map(
        (index) =>
          `<div class="clip" data-start="0" data-duration="20" data-track-index="${index}">Title</div><audio src="missing.wav" data-start="0" data-duration="20" data-track-index="${index + 1}"></audio>`,
      )
      .join("")}</main>`,
  );
  await writeFile(
    join(project.path, "Picture.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="red"/></svg>',
  );
  expect(
    (
      await request.put(`/api/cutroom/projects/${project.id}/timeline-view`, {
        data: settings,
      })
    ).ok(),
  ).toBe(true);
  const api = `/api/cutroom/projects/${project.id}`;
  const view = TimelineViewSchema.parse(
    await (await request.get(`${api}/timeline`)).json(),
  );
  expect(
    (
      await request.post(`${api}/commands`, {
        data: {
          expectedRevision: view.revision,
          commands: [
            { type: "setTrack", index: 0, name: "Interview picture" },
            { type: "setTrack", index: 1, name: "Dialogue and voiceover" },
          ],
        },
      })
    ).ok(),
  ).toBe(true);
  return project;
}

for (const [width, height] of [
  [1280, 800],
  [1720, 1050],
] as const) {
  for (const dpr of [1, 2]) {
    test.describe(`compact headers at ${width}x${height}, DPR ${dpr}`, () => {
      test.use({
        viewport: { width, height },
        deviceScaleFactor: dpr,
        permissions: ["microphone"],
      });
      test("176 px headers show their names and fit every revealed toggle", async ({
        page,
        request,
      }) => {
        const project = await createProject(request, {
          density: "compact",
          heights: {
            "0": 28,
            "1": 28,
            "2": 32,
            "3": 32,
            "4": 36,
            "5": 36,
            "6": 39,
            "7": 39,
          },
        });
        await page.goto(`/#project/${project.id}`);
        await expect(page.locator(".tl-head")).toHaveCount(8);
        expect((await page.locator(".tl-heads").boundingBox())!.width).toBe(
          176,
        );
        const picture = page.getByRole("group", {
          name: "V1: Interview picture",
          exact: true,
        });
        const audio = page.getByRole("group", {
          name: "A1: Dialogue and voiceover",
          exact: true,
        });
        await expect(picture.locator(".tl-head-id")).toHaveText("V1");
        // The code's tooltip preserves the full name and says what a click does.
        await expect(picture.locator(".tl-head-id")).toHaveAttribute(
          "data-tip",
          "Interview picture: turn off V1 for Insert and Overwrite",
        );
        await expect(audio.locator(".tl-head-id")).toHaveAttribute(
          "data-tip",
          "Dialogue and voiceover: turn off A1 for Insert and Overwrite",
        );
        const name = audio.getByRole("textbox", { name: "Name A1" });
        await expect(name).toHaveValue("Dialogue and voiceover");
        const gain = audio.getByRole("button", {
          name: "Gain A1",
          exact: true,
        });
        await expect(gain).toBeVisible();
        const restingGain = await gain.boundingBox();
        const mute = audio.getByRole("button", { name: "Mute A1" });
        await expect(mute).toHaveCSS("opacity", "0");
        const restingName = await name.boundingBox();
        await audio.hover();
        await expect(mute).toHaveCSS("opacity", "1");
        expect(await name.boundingBox()).toEqual(restingName);
        await expect(
          audio.getByRole("button", { name: "Sync lock A1" }),
        ).toBeHidden();
        await expect(
          audio.getByRole("button", { name: "Microphone input A1" }),
        ).toBeHidden();
        expect((await name.boundingBox())!.width).toBeGreaterThanOrEqual(40);
        expect(await gain.boundingBox()).toEqual(restingGain);
        await name.click({ position: { x: 4, y: 4 } });
        await expect(name).toBeFocused();
        await expect(mute).toHaveCSS("opacity", "0");
        await page.keyboard.press("Escape");
        await gain.dblclick();
        const gainInput = audio.getByRole("textbox", { name: "Gain A1 in dB" });
        await expect(gainInput).toBeFocused();
        await page.keyboard.press("Escape");
        await expect(audio.locator("button:visible")).toHaveCount(5);
        for (const armed of [false, true]) {
          if (armed) {
            // A compact head arms from its menu; the strip has no R until then.
            await audio.click({ button: "right", position: { x: 4, y: 8 } });
            await page
              .getByRole("menuitemcheckbox", { name: "Arm", exact: true })
              .click();
            await expect(
              page.getByRole("button", { name: "Arm A1", exact: true }),
            ).toHaveAttribute("aria-pressed", "true");
            // A compact head keeps one slot for voiceover: the armed R, then Stop during a take.
            await expect(
              audio.getByRole("button", { name: "Record voiceover" }),
            ).toBeHidden();
            await expect(
              audio.getByRole("button", { name: "Microphone input A1" }),
            ).toBeHidden();
          }
          const controls = await page.locator(".tl-head").evaluateAll((rows) =>
            rows.flatMap((row) => {
              const bounds = row.getBoundingClientRect();
              const code = row
                .querySelector(".tl-head-id")!
                .getBoundingClientRect();
              return [
                ...row.querySelectorAll(
                  ".tl-track-button, .vo-input, .vo-record, .tl-head-id, .tl-track-button > svg, .vo-input > svg, .vo-record > svg",
                ),
              ]
                .filter((element) => element.checkVisibility())
                .map((element) => {
                  const box = element.getBoundingClientRect();
                  return {
                    label:
                      element.getAttribute("aria-label") ??
                      element.closest("button")?.getAttribute("aria-label") ??
                      element.tagName,
                    insetTop: box.top - bounds.top,
                    insetBottom: bounds.bottom - box.bottom,
                    insetLeft: box.left - bounds.left,
                    insetRight: bounds.right - box.right,
                    height: box.height,
                    width: box.width,
                    centerOffset: Math.abs(
                      box.top + box.height / 2 - code.top - code.height / 2,
                    ),
                    button: element.matches("button"),
                  };
                });
            }),
          );
          for (const control of controls) {
            expect(control.insetTop, control.label).toBeGreaterThanOrEqual(2);
            expect(control.insetBottom, control.label).toBeGreaterThanOrEqual(
              2,
            );
            expect(control.insetLeft, control.label).toBeGreaterThanOrEqual(0);
            expect(control.insetRight, control.label).toBeGreaterThanOrEqual(0);
            expect(control.centerOffset, control.label).toBeLessThanOrEqual(
              0.5,
            );
            expect(control.width, control.label).toBeGreaterThan(10);
            if (control.button) expect(control.height, control.label).toBe(18);
          }
          await page.screenshot({
            path: test
              .info()
              .outputPath(`compact-${armed ? "armed" : "idle"}.png`),
          });
        }
      });
    });
  }

  for (const trackHeight of [28, 200]) {
    test.describe(`media drag at ${width}x${height}, ${trackHeight}px tracks`, () => {
      test.use({ viewport: { width, height } });
      test("keeps lanes still and previews the track created above them", async ({
        page,
        request,
      }) => {
        const project = await createProject(request, {
          density: trackHeight === 28 ? "compact" : "tall",
          heights: { "0": trackHeight, "6": trackHeight },
        });
        await page.goto(`/#project/${project.id}`);
        await expect(page.locator(".tl-lane").first()).toBeVisible();
        const positions = () =>
          page.locator(".tl-lane").evaluateAll((rows) =>
            rows.map((row) => ({
              index: row.getAttribute("data-row"),
              y: row.getBoundingClientRect().y,
            })),
          );
        const before = await positions();
        await startMediaDrag(
          page,
          page
            .getByRole("region", { name: "Media", exact: true })
            .getByRole("listitem")
            .filter({ hasText: "Picture.svg" }),
        );
        expect(await positions()).toEqual(before);
        const band = (await page.locator(".tl-drop-above").boundingBox())!;
        await page.mouse.move(band.x + 50, band.y + band.height / 2, {
          steps: 12,
        });
        const ghost = page.locator(".tl-ghost");
        await expect(ghost).toContainText("New video track");
        const preview = (await ghost.boundingBox())!;
        expect(await positions()).toEqual(before);
        expect(preview.y).toBe(before[0]!.y + 1);
        expect(preview.height).toBe((trackHeight === 28 ? 32 : 96) - 2);
        await page.mouse.up();
        await expect
          .poll(async () =>
            TimelineViewSchema.parse(
              await (
                await request.get(
                  `/api/cutroom/projects/${project.id}/timeline`,
                )
              ).json(),
            ).timeline.clips.some((clip) => clip.src === "Picture.svg"),
          )
          .toBe(true);
        const created = page.locator(".tl-clip.image");
        await expect(created).toBeVisible();
        const actual = (await created.boundingBox())!;
        expect(actual.y).toBe(preview.y);
        expect(actual.height).toBe(preview.height);
      });
    });
  }
}

test("track density is chosen from the bar's menu by keyboard", async ({
  page,
  request,
}) => {
  const project = await createProject(request, {
    density: "normal",
    heights: {},
  });
  await page.goto(`/#project/${project.id}`);
  const more = page.getByRole("button", { name: "More", exact: true });
  const menu = page.getByRole("menu", { name: "More" });
  const row = (name: string) =>
    menu.getByRole("menuitemradio", { name, exact: true });
  const height = page.getByRole("separator", {
    name: "Height V1",
    exact: true,
  });
  const normal = await height.getAttribute("aria-valuenow");
  await more.focus();
  await more.press("Enter");
  await expect(row("Normal tracks")).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("c");
  await expect(row("Compact tracks")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(menu).toBeHidden();
  await expect(more).toBeFocused();
  await expect(height).toHaveAttribute("aria-valuenow", "32");
  await more.press("Enter");
  await expect(row("Compact tracks")).toHaveAttribute("aria-checked", "true");
  await page.keyboard.type("no");
  await expect(row("Normal tracks")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(more).toBeFocused();
  await expect(height).toHaveAttribute("aria-valuenow", normal!);
});

for (const [width, height] of [
  [1440, 900],
  [1720, 1050],
] as const)
  test(`Normal and Tall keep the 176 px name row and controls at ${width}x${height}`, async ({
    page,
    request,
  }, info) => {
    await page.setViewportSize({ width, height });
    const project = await createProject(request, {
      density: "normal",
      heights: {},
    });
    await page.context().grantPermissions(["microphone"]);
    await page.goto(`/#project/${project.id}`);
    await page.getByRole("button", { name: "Arm A1", exact: true }).click();
    const audio = page.getByRole("group", {
      name: "A1: Dialogue and voiceover",
      exact: true,
    });
    await audio.getByRole("button", { name: "Sync lock A1" }).click();
    for (const density of ["Normal", "Tall", "Compact", "Normal"]) {
      await (await menuRow(page, "More", `${density} tracks`)).click();
      expect((await page.locator(".tl-heads").boundingBox())!.width).toBe(176);
      const sync = audio.getByRole("button", { name: "Sync lock A1" });
      await expect(sync).toHaveAttribute("aria-pressed", "false");
      const bounds = (await audio.boundingBox())!;
      for (const control of await audio.locator("button:visible").all()) {
        const box = (await control.boundingBox())!;
        expect(box.x + box.width).toBeLessThanOrEqual(bounds.x + bounds.width);
      }
      await page.screenshot({
        path: info.outputPath(`${density.toLowerCase()}.png`),
      });
      const name = audio.getByRole("textbox", { name: "Name A1", exact: true });
      const record = audio
        .locator(".tl-head-buttons")
        .getByRole("button", { name: "Record voiceover" });
      if (density === "Compact") {
        await expect(name).toBeVisible();
        await expect(name).toHaveValue("Dialogue and voiceover");
        await expect(record).toBeHidden();
        continue;
      }
      await expect(name).toBeVisible();
      await expect(name).toHaveValue("Dialogue and voiceover");
      await expect(record).toBeVisible();
      const title = (await audio.locator(".tl-head-title").boundingBox())!;
      const controls = (await audio.locator(".tl-head-buttons").boundingBox())!;
      expect(controls.y).toBeGreaterThanOrEqual(title.y + title.height);
      expect(
        (await audio
          .getByRole("button", { name: "Lock A1", exact: true })
          .boundingBox())!.height,
      ).toBe(20);
    }
  });

test("clicking the middle of a compact track name edits it instead of locking the track", async ({
  page,
  request,
}) => {
  const project = await createProject(request, { density: "compact" });
  await page.goto(`/#project/${project.id}`);
  const name = page.getByRole("textbox", { name: "Name A1", exact: true });
  for (const setting of ["Auto-select", "Sync lock"]) {
    await name.click({ button: "right", position: { x: 4, y: 4 } });
    await page
      .getByRole("menuitemcheckbox", { name: setting, exact: true })
      .click();
  }
  await expect(
    page.getByRole("button", { name: "Sync lock A1" }),
  ).toHaveAttribute("aria-pressed", "false");
  const box = (await name.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(name).toBeFocused();
  await expect(
    page.getByRole("button", { name: "Lock A1", exact: true }),
  ).toHaveAttribute("aria-pressed", "false");
});

test("a muted compact head keeps M, its name and the gain in place on hover", async ({
  page,
  request,
}) => {
  const project = await createProject(request, { density: "normal" });
  const api = `/api/cutroom/projects/${project.id}`;
  const { revision } = TimelineViewSchema.parse(
    await (await request.get(`${api}/timeline`)).json(),
  );
  expect(
    (
      await request.post(`${api}/commands`, {
        data: {
          expectedRevision: revision,
          commands: [
            { type: "setTrack", index: 3, name: "B-roll sound", muted: true },
          ],
        },
      })
    ).ok(),
  ).toBe(true);

  await page.goto(`/#project/${project.id}`);
  const head = page.getByRole("group", {
    name: "A2: B-roll sound",
    exact: true,
  });
  await expect(head).toHaveAttribute("data-compact", "");
  const name = head.getByRole("textbox", { name: "Name A2", exact: true });
  const mute = head.getByRole("button", { name: "Mute A2", exact: true });
  const gain = head.getByRole("button", { name: "Gain A2", exact: true });
  await expect(name).toHaveValue("B-roll sound");
  await expect(mute).toHaveText("M");
  await expect(mute).toHaveCSS("opacity", "1");
  await expect(gain).toBeVisible();
  // Every audio gain shares one right edge, whatever the lane's height.
  const right = async (id: string) => {
    const box = (await page
      .getByRole("button", { name: `Gain ${id}`, exact: true })
      .boundingBox())!;
    return box.x + box.width;
  };
  expect(await right("A2")).toBe(await right("A1"));
  const place = async () => ({
    name: await name.boundingBox(),
    mute: await mute.boundingBox(),
    gain: await gain.boundingBox(),
  });
  const resting = await place();
  await head.hover();
  const solo = head.getByRole("button", { name: "Solo A2" });
  await expect(solo).toHaveCSS("opacity", "1");
  expect(await place()).toEqual(resting);
  expect(resting.mute!.x).toBeLessThan((await solo.boundingBox())!.x);
  await expect(head.getByRole("button", { name: "Arm A2" })).toBeHidden();
  await name.click();
  await expect(name).toBeFocused();
  await expect(mute).toHaveCSS("opacity", "1");
  await expect(solo).toHaveCSS("opacity", "0");
});

test("headers show state at rest, every switch on approach, and light a switch a menu toggled", async ({
  page,
  request,
}) => {
  const project = await createProject(request, {
    density: "normal",
    heights: {},
  });
  await page.goto(`/#project/${project.id}`);
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  const opacity = (name: string) =>
    button(name).evaluate((element) => getComputedStyle(element).opacity);
  const away = async () => {
    const viewer = (await page
      .getByRole("region", { name: "Viewer" })
      .boundingBox())!;
    await page.mouse.move(viewer.x + 20, viewer.y + 20);
  };
  await expect(page.locator(".tl-head")).toHaveCount(8);
  await away();

  for (const name of [
    "Lock V1",
    "Auto-select V1",
    "Lock A1",
    "Auto-select A1",
    "Enable V1",
    "Mute A1",
    "Solo A1",
    "Arm A1",
    "Sync lock A1",
  ])
    await expect.poll(() => opacity(name)).toBe("0");

  // Pointing at a header shows its whole row in place; focus inside it does too.
  const a1 = page.getByRole("group", {
    name: "A1: Dialogue and voiceover",
    exact: true,
  });
  const lock = (await button("Lock A1").boundingBox())!;
  await a1.hover({ position: { x: 60, y: 8 } });
  await expect.poll(() => opacity("Mute A1")).toBe("1");
  await expect.poll(() => opacity("Arm A1")).toBe("1");
  await expect.poll(() => opacity("Lock A1")).toBe("1");
  await expect.poll(() => opacity("Auto-select A1")).toBe("1");
  await expect.poll(() => opacity("Sync lock A1")).toBe("1");
  expect(await button("Lock A1").boundingBox()).toEqual(lock);
  await away();
  await expect.poll(() => opacity("Mute A1")).toBe("0");
  await a1.getByRole("textbox", { name: "Name A1", exact: true }).focus();
  await expect.poll(() => opacity("Solo A1")).toBe("1");
  await expect.poll(() => opacity("Auto-select A1")).toBe("1");
  await page.keyboard.press("Escape");

  // The resting hit target also works without a separate hover.
  await expect.poll(() => opacity("Lock A1")).toBe("0");
  await button("Lock A1").click();
  await expect(button("Lock A1")).toHaveAttribute("aria-pressed", "true");
  await away();
  await expect.poll(() => opacity("Lock A1")).toBe("1");

  await button("Mute A1").click();
  await expect(button("Mute A1")).toHaveAttribute("aria-pressed", "true");
  await away();
  await expect.poll(() => opacity("Mute A1")).toBe("1");

  // Only a setting that costs you is boxed: auto-select off is a quiet glyph, sync lock off is
  // boxed and stays in view.
  const boxed = (name: string) =>
    button(name).evaluate(
      (element) =>
        getComputedStyle(element).backgroundColor !== "rgba(0, 0, 0, 0)",
    );
  await button("Auto-select A1").click();
  await expect(button("Auto-select A1")).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  await a1.hover({ position: { x: 60, y: 8 } });
  await button("Sync lock A1").click();
  await expect(button("Sync lock A1")).toHaveAttribute("aria-pressed", "false");
  await away();
  await expect.poll(() => boxed("Auto-select A1")).toBe(false);
  await expect
    .poll(() =>
      button("Auto-select A1").evaluate(
        (element) => getComputedStyle(element).backgroundImage,
      ),
    )
    .toMatch(/^linear-gradient/);
  await expect
    .poll(() =>
      button("Auto-select V1").evaluate(
        (element) => getComputedStyle(element).backgroundImage,
      ),
    )
    .toBe("none");
  await expect.poll(() => boxed("Mute A1")).toBe(true);
  await expect.poll(() => boxed("Sync lock A1")).toBe(true);
  await expect.poll(() => opacity("Sync lock A1")).toBe("1");

  // A key activates the menu switch. It lights even with the pointer outside the head.
  await a1.click({ button: "right", position: { x: 60, y: 8 } });
  await away();
  await page
    .getByRole("menuitemcheckbox", { name: "Lock", exact: true })
    .press("Enter");
  await expect(button("Lock A1")).toHaveAttribute("aria-pressed", "false");
  await expect(button("Lock A1")).toHaveAttribute("data-flash");
  await expect.poll(() => opacity("Lock A1")).toBe("1");
  await expect(button("Lock A1")).not.toHaveAttribute("data-flash");
  await expect.poll(() => opacity("Lock A1")).toBe("0");

  // FX goes grey when every effect is bypassed, and says so to a screen reader too.
  const api = `/api/cutroom/projects/${project.id}`;
  const fx = async (enabled: boolean) => {
    const { revision } = TimelineViewSchema.parse(
      await (await request.get(`${api}/timeline`)).json(),
    );
    const response = await request.post(`${api}/commands`, {
      data: {
        expectedRevision: revision,
        commands: [
          {
            type: "setTrack",
            index: 1,
            fx: [{ type: "limiter", params: { limit: -18 }, enabled }],
          },
        ],
      },
    });
    expect(response.ok()).toBe(true);
  };
  const color = (name: string) =>
    button(name).evaluate((element) => getComputedStyle(element).color);
  await fx(true);
  await expect.poll(() => color("Effects on A1")).toBe("rgb(237, 237, 237)");
  await fx(false);
  await expect
    .poll(() => color("Effects on A1, all bypassed"))
    .toBe("rgb(156, 156, 156)");

  // The destination is a paper chip, and the pointer still shows on it.
  const chip = button("A1 destination");
  await expect(chip).toHaveAttribute("aria-pressed", "true");
  await expect
    .poll(() =>
      chip.evaluate((element) => {
        const { backgroundColor, color } = getComputedStyle(element);
        return { backgroundColor, color };
      }),
    )
    .toEqual({
      backgroundColor: "rgb(237, 237, 237)",
      color: "rgb(17, 17, 17)",
    });
  const hover = () =>
    chip.evaluate((element) => {
      const { backgroundColor, opacity } = getComputedStyle(
        element,
        "::before",
      );
      return { backgroundColor, opacity };
    });
  await expect.poll(hover).toMatchObject({ opacity: "0" });
  await chip.hover();
  await expect
    .poll(hover)
    .toEqual({ backgroundColor: "rgba(0, 0, 0, 0.16)", opacity: "1" });
});
