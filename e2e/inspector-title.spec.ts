import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { APIRequestContext, Page } from "@playwright/test";
import { z } from "zod";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import type { CommandInput } from "../src/shared/timeline/schema";
import { seekFrame } from "./position-helpers";
import { expect, test } from "./fixtures";
import { historyStep, openMenuGroup } from "./menus";

const HistorySchema = z.object({
  entries: z.array(z.object({ undone: z.boolean() })),
});

/** A starter project with one lower third on its own track, and the calls the tests check with. */
async function titleProject(request: APIRequestContext, name: string) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name, width: 1920, height: 1080, duration: 12 },
      })
    ).json(),
  );
  const path = `/api/cutroom/projects/${project.id}`;
  const read = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${path}/timeline`)).json(),
    );
  const edit = async (commands: CommandInput[]) => {
    const response = await request.post(`${path}/commands`, {
      data: {
        composition: "index.html",
        expectedRevision: (await read()).revision,
        label: "Set up",
        commands,
      },
    });
    expect(response.status(), await response.text()).toBe(200);
  };
  await edit([
    { type: "setTrack", index: 3, kind: "video" },
    {
      type: "insert",
      track: 3,
      at: 60,
      clip: {
        kind: "title",
        id: "lower",
        text: "Ada Lovelace",
        duration: 150,
        title: { font: "Instrument Sans" },
      },
    },
  ]);
  return {
    project,
    edit,
    title: async () =>
      (await read()).timeline.clips.find((clip) => clip.id === "lower"),
    steps: async () =>
      HistorySchema.parse(
        await (await request.get(`${path}/history`)).json(),
      ).entries.filter((entry) => !entry.undone).length,
  };
}

const openTitle = async (page: Page, projectId: string) => {
  await page.goto(`/#project/${projectId}`);
  await page.locator('.tl-lanes [data-clip="lower"]').click();
  // Past the entrance and before the exit, so the picture shows the title at rest.
  await seekFrame(page, 120);
  return page.getByRole("complementary", { name: "Inspector" });
};

test("each Title control changes the picture and is one undo step", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const { project, edit, title, steps } = await titleProject(
    request,
    "Title inspector",
  );
  const inspector = await openTitle(page, project.id);
  await expect(inspector).toContainText("Title on V4");
  const shown = page.frameLocator("iframe[data-live]").locator("#lower");
  await expect(shown).toHaveCSS("font-size", "64px");

  /** Runs one control change, then checks it took exactly one history step. */
  const change = async (act: () => Promise<void>) => {
    const before = await steps();
    await act();
    await expect.poll(steps).toBe(before + 1);
  };
  const choose = (menu: string, option: string) => async () => {
    await inspector.getByRole("combobox", { name: menu, exact: true }).click();
    await page
      .getByRole("listbox", { name: `${menu} options`, exact: true })
      .getByRole("option", { name: option, exact: true })
      .click();
  };
  const type = (field: string, value: string) => async () => {
    const input = inspector.getByRole("textbox", { name: field, exact: true });
    await input.fill(value);
    await input.press("Enter");
  };

  await change(type("Size", "96"));
  await expect(shown).toHaveCSS("font-size", "96px");

  await change(choose("Weight", "Bold"));
  await expect(shown).toHaveCSS("font-weight", "700");

  await change(type("Colour hex", "ffcc00"));
  await expect(shown).toHaveCSS("color", "rgb(255, 204, 0)");

  // The system picker reports colours as it moves; the one it closes on is the single edit.
  await change(() =>
    inspector.getByLabel("Colour", { exact: true }).fill("#00ff88"),
  );
  await expect(shown).toHaveCSS("color", "rgb(0, 255, 136)");

  await change(() =>
    inspector.getByRole("radio", { name: "Align right" }).click(),
  );
  await expect(shown).toHaveCSS("text-align", "right");
  // The arrows move the choice like native radios and never reach the timeline's playhead.
  const now = await page.locator(".edit-now").textContent();
  await change(() =>
    inspector.getByRole("radio", { name: "Align right" }).press("ArrowLeft"),
  );
  await expect(shown).toHaveCSS("text-align", "center");
  await expect(
    inspector.getByRole("radio", { name: "Align centre" }),
  ).toBeFocused();
  await expect(page.locator(".edit-now")).toHaveText(now!);

  await change(() =>
    inspector.getByRole("checkbox", { name: "Plate" }).check(),
  );
  await expect(shown).toHaveCSS("background-color", "rgba(0, 0, 0, 0.7)");
  await change(type("Plate colour hex", "#ffffff"));
  await change(type("Plate opacity", "100"));
  await expect(shown).toHaveCSS("background-color", "rgb(255, 255, 255)");

  await change(() =>
    inspector.getByRole("checkbox", { name: "Shadow" }).check(),
  );
  await expect(shown).toHaveCSS(
    "text-shadow",
    "rgba(0, 0, 0, 0.7) 0px 5.76px 12px",
  );
  await change(type("Blur", "20"));
  await expect(shown).toHaveCSS(
    "text-shadow",
    "rgba(0, 0, 0, 0.7) 0px 5.76px 20px",
  );
  await change(() =>
    inspector.getByRole("checkbox", { name: "Stroke" }).check(),
  );
  await expect(shown).toHaveCSS("-webkit-text-stroke-width", "6px");
  await change(type("Stroke colour hex", "#3366ff"));
  await expect(shown).toHaveCSS(
    "-webkit-text-stroke-color",
    "rgb(51, 102, 255)",
  );
  await change(type("Width", "5"));
  await expect(shown).toHaveCSS("-webkit-text-stroke-width", "10px");
  expect((await title())?.title).toMatchObject({
    shadow: { color: "#000000b3", blur: 20 },
    stroke: { color: "#3366ff", width: 5 },
  });

  await change(choose("Font", "Default"));
  await expect(shown).not.toHaveAttribute("data-title-font");
  await change(choose("Font", "Instrument Sans"));
  await expect(shown).toHaveAttribute("data-title-font", "Instrument Sans");

  await change(choose("In preset", "Slide"));
  await change(type("In", "20f"));
  await change(choose("Out preset", "None"));
  await expect(
    inspector.getByRole("textbox", { name: "Out", exact: true }),
  ).toBeDisabled();
  expect((await title())?.title).toMatchObject({
    in: { preset: "slide", frames: 20 },
    out: { preset: "none" },
  });
  // Mid-entrance on the picture: partly faded and still below its resting place. The resting
  // place is read after the entrance, once the new preset has reached the picture.
  const opacity = () =>
    shown.evaluate((element) => Number(getComputedStyle(element).opacity));
  await seekFrame(page, 120);
  await expect.poll(opacity).toBe(1);
  const rest = (await shown.boundingBox())!.y;
  await seekFrame(page, 62);
  await expect
    .poll(async () => ({
      faded: (await opacity()) < 1,
      below: (await shown.boundingBox())!.y > rest,
    }))
    .toEqual({ faded: true, below: true });
  await seekFrame(page, 120);

  // A drag off the preset, then a new preset: the offset goes in the same step and comes back
  // with one undo.
  await edit([{ type: "setClip", clipId: "lower", x: 300, y: -200 }]);
  await expect(
    inspector.getByRole("textbox", { name: "Position X", exact: true }),
  ).toHaveValue("300 px");
  await expect(shown).toHaveAttribute("data-x", "300");
  const lowerLeft = (await shown.boundingBox())!;
  // A preset change swaps the title for new markup in place, so a box read can catch the old,
  // removed element and come back empty. The poll reads again until the new one has moved.
  const shownY = async () => (await shown.boundingBox())?.y;
  await change(choose("Position", "Top"));
  await expect.poll(shownY).toBeLessThan(lowerLeft.y);
  expect(await title()).toMatchObject({
    x: null,
    y: null,
    title: { position: "top" },
  });
  await historyStep(page, "Undo");
  await expect
    .poll(title)
    .toMatchObject({ x: 300, y: -200, title: { position: "lower-left" } });
  await expect.poll(shownY).toBe(lowerLeft.y);

  // Position keyframes stay, and play from the new preset.
  await edit([
    { type: "setClip", clipId: "lower", x: null, y: null },
    {
      type: "setKeyframes",
      clipId: "lower",
      property: "position",
      points: [
        { frame: 0, value: { x: 0, y: 0 } },
        { frame: 30, value: { x: 30, y: 0 } },
      ],
    },
  ]);
  await expect.poll(async () => (await title())?.keyframes).toBeTruthy();
  const { keyframes } = (await title())!;
  await change(choose("Position", "Top"));
  expect(await title()).toMatchObject({
    keyframes,
    title: { position: "top" },
  });
});

test("a title Cutroom cannot read shows why in place of its controls", async ({
  page,
  request,
}) => {
  const { project } = await titleProject(request, "Title states");
  const inspector = await openTitle(page, project.id);
  const section = inspector.locator(".inspector-title");
  const controls = section.locator("input, button:not([role=option])");
  await expect(controls).toHaveCount(17);

  const file = join(project.path, "index.html");
  const source = await readFile(file, "utf8");
  expect(source).toContain('data-title-size="64px"');
  await writeFile(
    file,
    source.replace('data-title-size="64px"', 'data-title-size="huge"'),
  );
  await expect(section).toContainText(
    "This title's data-title-size is not a value Cutroom writes. Edit it in the source.",
  );
  await expect(controls).toHaveCount(0);
  await expect(inspector).toContainText("Title on V4");
});

test("a new project's Font menu offers four fonts, and each draws its own face", async ({
  page,
  request,
}) => {
  const { project, steps } = await titleProject(request, "Title fonts");
  const inspector = await openTitle(page, project.id);
  const font = inspector.getByRole("combobox", { name: "Font", exact: true });
  await font.click();
  const options = page.getByRole("listbox", {
    name: "Font options",
    exact: true,
  });
  await expect(options.getByRole("option")).toHaveText([
    // Beside it, the font it stands for.
    "DefaultInstrument Sans",
    "Instrument Sans",
    "Oswald",
    "Fraunces",
    "Martian Mono",
    "Add font...",
  ]);
  await page.keyboard.press("Escape");

  const preview = page.frameLocator("iframe[data-live]");
  const widths = new Set<number>();
  for (const family of [
    "Instrument Sans",
    "Oswald",
    "Fraunces",
    "Martian Mono",
  ]) {
    if (family !== "Instrument Sans") {
      const before = await steps();
      await font.click();
      await options.getByRole("option", { name: family, exact: true }).click();
      await expect.poll(steps).toBe(before + 1);
    }
    const shown = preview.locator("#lower");
    await expect(shown).toHaveAttribute("data-title-font", family);
    // The face itself loaded, so the words are not set in a fallback.
    await expect
      .poll(() =>
        shown.evaluate(
          (element, name) =>
            element.ownerDocument.fonts.check(`600 64px "${name}"`) &&
            [...element.ownerDocument.fonts].some(
              (face) =>
                face.family.replaceAll('"', "") === name &&
                face.status === "loaded",
            ),
          family,
        ),
      )
      .toBe(true);
    widths.add(Math.round((await shown.boundingBox())!.width));
  }
  // Four faces, four different widths for the same words.
  expect(widths.size).toBe(4);
});

test("Copy style and Paste style give several titles one title's look in one undo step", async ({
  page,
  request,
}) => {
  const { project, edit, steps } = await titleProject(request, "Title style");
  await edit([
    { type: "setTrack", index: 4, kind: "video" },
    ...(["second", "third"] as const).map((id, index): CommandInput => ({
      type: "insert",
      track: 3 + index,
      at: 240,
      clip: { kind: "title", id, text: id, duration: 60 },
    })),
    {
      type: "setClip",
      clipId: "lower",
      title: {
        size: 96,
        color: "#ffcc00",
        plate: "#112233cc",
        position: "top",
        in: { preset: "wipe", frames: 20 },
      },
    },
  ]);
  const titles = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    ).timeline.clips.flatMap((clip) =>
      clip.title ? [[clip.id, clip.title] as const] : [],
    );
  const style = Object.fromEntries(await titles()).lower!;
  const plain = Object.fromEntries(await titles()).second!;
  const menu = async (id: string) => {
    await page
      .locator(`.tl-lanes [data-clip="${id}"]`)
      .click({ button: "right" });
    return openMenuGroup(page, "Look");
  };

  await page.goto(`/#project/${project.id}`);
  await page.locator('.tl-lanes [data-clip="lower"]').click();
  // Nothing copied yet, so only Copy style is offered.
  await expect(
    (await menu("lower")).getByRole("menuitem", { name: "Paste style" }),
  ).toBeDisabled();
  await page
    .getByRole("menu")
    .getByRole("menuitem", { name: "Copy style" })
    .click();

  await page.locator('.tl-lanes [data-clip="second"]').click();
  await page
    .locator('.tl-lanes [data-clip="third"]')
    .click({ modifiers: ["Shift"] });
  const before = await steps();
  await (
    await menu("third")
  )
    .getByRole("menuitem", { name: "Paste style" })
    .click();
  await expect.poll(steps).toBe(before + 1);
  expect(Object.fromEntries(await titles())).toEqual({
    lower: style,
    second: style,
    third: style,
  });
  // The words stay each title's own.
  await expect(
    page.frameLocator("iframe[data-live]").locator("#third"),
  ).toHaveText("third");

  await historyStep(page, "Undo");
  await expect
    .poll(async () => Object.fromEntries(await titles()))
    .toEqual({ lower: style, second: plain, third: plain });
});

test("a title goes by its first line and its length fields show every digit", async ({
  page,
  request,
}) => {
  const { project, edit, title } = await titleProject(request, "Title name");
  const inspector = await openTitle(page, project.id);
  const header = inspector.locator(".inspector-clip strong");
  const label = page.locator('[data-clip-label="lower"]');
  await expect(header).toHaveText("Ada Lovelace");
  await expect(label.locator(".tl-name").first()).toHaveText("Ada Lovelace");
  // The name already is the first line, so the label does not repeat it underneath.
  await expect(label.locator(".tl-text")).toHaveCount(0);

  await edit([
    { type: "setClip", clipId: "lower", text: "Grace Hopper\nRear Admiral" },
  ]);
  await expect(header).toHaveText("Grace Hopper");
  await expect(label.locator(".tl-name").first()).toHaveText("Grace Hopper");
  expect((await title())?.id).toBe("lower");

  // The default 0.4 s entrance is 00:00:00:12 at 30 fps: the field must show its last digit,
  // also when the inspector scrolls. Headless Chromium hides scrollbars, so the content gives up
  // the width the app's own scrollbar takes.
  await inspector
    .locator(".inspector-content")
    .evaluate((content: HTMLElement) => {
      content.style.paddingRight = "var(--scrollbar-size)";
    });
  for (const name of ["In", "Out"]) {
    const field = inspector.getByRole("textbox", { name, exact: true });
    await expect(field).toHaveValue(/^00:00:00:\d\d$/);
    // Text wider than the field scrolls inside it instead of showing.
    expect(
      await field.evaluate(
        (input: HTMLInputElement) => input.scrollWidth - input.clientWidth,
      ),
    ).toBe(0);
  }
});
