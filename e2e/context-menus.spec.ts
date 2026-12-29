import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { keymap } from "../src/client/keymap";
import type { Action } from "../src/client/keymap";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";
import { createPositionProject } from "./position-helpers";
import { menuRow, openMenuGroup, readRow } from "./menus";

/** Picture on V1 with its linked sound on A1, and a title on V2, from a 12 second source. */
async function open(page: Page, request: APIRequestContext) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: `Context menus ${Date.now()}` },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=320x180:r=30:d=12",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=12",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-c:a",
    "aac",
    "-shortest",
    join(project.path, "source.mp4"),
  ]);
  const path = join(project.path, "index.html");
  await writeFile(
    path,
    (await readFile(path, "utf8")).replace(
      /<main([^>]*)data-duration="12"([^>]*)>[\s\S]*<\/main>/,
      `<main$1data-duration="12"$2>
    <video src="source.mp4" muted id="picture" class="clip" data-label="Picture" data-start="0" data-duration="4" data-track-index="0" data-link="pair"></video>
    <audio src="source.mp4" id="sound" class="clip" data-label="Sound" data-start="0" data-duration="4" data-track-index="1" data-link="pair"></audio>
    <div id="title" class="clip" data-label="Title" data-start="6" data-duration="2" data-track-index="2">Title</div>
    </main>`,
    ),
  );
  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  await expect(timeline.locator("[data-clip]")).toHaveCount(3);
  const read = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    ).timeline;
  return { project, timeline, read, before: await read() };
}

const menu = (page: Page, name: string | RegExp = /./) =>
  page.getByRole("menu", { name });
/** A menu row backed by a keymap action, found by the label the keymap gives it. */
const row = (list: Locator, action: Action) =>
  list.getByRole("menuitem", { name: keymap[action].label, exact: true });
/** A row that opens a group of rows beside it. */
const group = (list: Locator, name: string) =>
  list.getByRole("menuitem", { name, exact: true });

test("a long name in a menu ends in an ellipsis and leaves the shortcuts in view", async ({
  page,
  request,
}) => {
  const { project } = await open(page, request);
  const url = `/api/cutroom/projects/${project.id}`;
  const { revision } = TimelineViewSchema.parse(
    await (await request.get(`${url}/timeline`)).json(),
  );
  const renamed = await request.post(`${url}/commands`, {
    data: {
      expectedRevision: revision,
      commands: [
        {
          type: "setTrack",
          index: 0,
          name: "The wide camera from the back of the room, second take",
        },
      ],
    },
  });
  expect(renamed.ok()).toBe(true);
  // The rename came from outside, so the menu names it once the page has heard of it.
  await expect
    .poll(async () => (await readRow(page, "Project", /^Undo/)).label)
    .toContain("The wide camera");
  const undo = await menuRow(page, "Project", /^Undo/);
  const box = (await menu(page, "Project").boundingBox())!;
  const keys = (await undo.locator("kbd").boundingBox())!;
  expect(keys.x + keys.width).toBeLessThan(box.x + box.width);
  expect(
    await menu(page, "Project").evaluate(
      (list) => list.scrollWidth - list.clientWidth,
    ),
  ).toBe(0);
});

test("the clip menu acts on the selection through the same edits as the keys", async ({
  page,
  request,
}) => {
  const { timeline, read, before } = await open(page, request);
  const clips = menu(page, "Clip");

  // A right-click selects the clip with its linked partner, as a click does.
  await timeline.locator('[data-clip="picture"]').click({ button: "right" });
  await expect(clips).toBeVisible();
  await expect(timeline.locator("[data-clip].selected")).toHaveCount(2);

  // Each row shows the keymap's own label and first key.
  for (const action of [
    "editCut",
    "editCopy",
    "editPaste",
    "editM2SplitClip",
    "editBackspace",
    "editDelete",
    "editClipEnabled",
    "editSelectClipsSelectTrackAfter",
  ] as const)
    await expect(row(clips, action).locator("kbd")).toHaveText(
      keymap[action].keys[0],
    );
  // Nothing is copied yet, and the playhead is at the clip's first frame, not inside it.
  const paste = row(clips, "editPaste");
  await expect(paste).toBeDisabled();
  await expect(paste).toHaveAttribute("aria-disabled", "true");
  await expect(paste).toHaveCSS("opacity", "1");
  await paste.hover();
  expect(
    await paste.evaluate(
      (button) => getComputedStyle(button, "::before").display,
    ),
  ).toBe("none");
  await paste.click({ force: true });
  await expect(clips).toBeVisible();
  await expect(row(clips, "editM2SplitClip")).toBeDisabled();

  // Arrows skip unavailable rows and wrap; letters search; Escape closes.
  await page.keyboard.press("ArrowDown");
  await expect(row(clips, "editCut")).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(row(clips, "editBackspace")).toBeFocused();
  // Right opens a group's rows beside it with the first focused, and Left goes back to the group.
  await page.keyboard.press("s");
  const speed = group(clips, "Speed");
  await expect(speed).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(speed).toHaveAttribute("aria-expanded", "true");
  await expect(
    menu(page, "Speed").getByRole("menuitemcheckbox", {
      name: keymap.clipRetimeControls.label,
    }),
  ).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(menu(page, "Speed")).toBeHidden();
  await expect(speed).toBeFocused();
  // Enter opens one too, and Escape closes only the submenu.
  await page.keyboard.press("l");
  await expect(group(clips, "Look")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(
    menu(page, "Look").getByRole("menuitem", { name: "Copy style" }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu(page, "Look")).toBeHidden();
  await expect(group(clips, "Look")).toBeFocused();
  await page.keyboard.press("End");
  await expect(
    clips.getByRole("menuitemcheckbox", { name: "Inspector" }),
  ).toBeFocused();
  await page.keyboard.press("r");
  await expect(row(clips, "editDelete")).toBeFocused();
  await page.keyboard.press("r");
  await expect(
    clips.getByRole("menuitem", { name: "Reveal media" }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(clips).toBeHidden();
  // Escape closed the menu and nothing else: the clips are still selected.
  await expect(timeline.locator("[data-clip].selected")).toHaveCount(2);

  // Lift from the menu is the X key's edit, and one undo step.
  await timeline.locator('[data-clip="picture"]').click({ button: "right" });
  await row(clips, "editBackspace").click();
  await expect
    .poll(async () => (await read()).clips.map((clip) => clip.id))
    .toEqual(["title"]);
  await page.keyboard.press("Control+z");
  await expect.poll(read).toEqual(before);

  // The menu key and Shift+F10 open it for the selection, with the first row focused.
  await timeline.locator('[data-clip="title"]').click();
  for (const key of ["ContextMenu", "Shift+F10"]) {
    await page.keyboard.press(key);
    await expect(row(clips, "editCut")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(clips).toBeHidden();
  }
  await page.keyboard.press("Shift+F10");
  await page.keyboard.press("t");
  await expect(row(clips, "editClipEnabled")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect
    .poll(
      async () =>
        (await read()).clips.find((clip) => clip.id === "title")?.enabled,
    )
    .toBe(false);
  await page.keyboard.press("Control+z");
  await expect.poll(read).toEqual(before);

  // Empty lane: nothing stays selected, so only what needs no clip is offered.
  const lane = (await page.locator('.tl-lane[data-row="2"]').boundingBox())!;
  const shown = (await page.locator(".tl-scroll").boundingBox())!;
  await page.mouse.click(shown.x + shown.width - 60, lane.y + lane.height / 2, {
    button: "right",
  });
  await expect(timeline.locator("[data-clip].selected")).toHaveCount(0);
  await expect(row(clips, "editBackspace")).toHaveCount(0);
  await expect(row(clips, "editSelectClipsSelectTrackAfter")).toBeEnabled();
  await page.keyboard.press("Escape");

  // Reveal media hands focus to the clip's file in Media.
  await timeline.locator('[data-clip="picture"]').click({ button: "right" });
  await clips.getByRole("menuitem", { name: "Reveal media" }).click();
  await expect(
    page.locator('.media-row[data-path="source.mp4"]'),
  ).toBeFocused();

  // Sound alone has no speed to show or reset, so its Speed group is dimmed and the keys pass it.
  await page.keyboard.press("Control+4");
  await expect(timeline.locator("[data-clip].selected")).toHaveCount(2);
  await page.keyboard.press("Control+Alt+l");
  await expect
    .poll(async () => (await read()).clips.every((clip) => !clip.link))
    .toBe(true);
  await timeline.locator('[data-clip="sound"]').click();
  await page.keyboard.press("Shift+F10");
  await expect(group(clips, "Speed")).toBeDisabled();
  await page.keyboard.press("s");
  await expect(row(clips, "editSelectClipsSelectTrackAfter")).toBeFocused();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+z");
  await expect.poll(read).toEqual(before);
});

test("a right-click on a gap closes that gap or every gap, each in one Undo", async ({
  page,
  request,
}) => {
  const { project, timeline, read } = await open(page, request);
  const url = `/api/cutroom/projects/${project.id}`;
  const { revision } = TimelineViewSchema.parse(
    await (await request.get(`${url}/timeline`)).json(),
  );
  const added = await request.post(`${url}/commands`, {
    data: {
      expectedRevision: revision,
      commands: [150, 240, 330].map((at, index) => ({
        type: "insert",
        track: 0,
        at,
        clip: {
          kind: "title",
          id: `card-${index + 1}`,
          text: "Card",
          duration: 30,
        },
      })),
    },
  });
  expect(added.ok(), await added.text()).toBe(true);
  await expect(timeline.locator("[data-clip]")).toHaveCount(6);
  const starts = async () =>
    Object.fromEntries(
      (await read()).clips.map(({ id, start }) => [id, start]),
    );
  const placed = {
    picture: 0,
    sound: 0,
    title: 180,
    "card-1": 150,
    "card-2": 240,
    "card-3": 330,
  };
  expect(await starts()).toEqual(placed);
  const openGap = async () => {
    const left = (await timeline
      .locator('[data-clip="card-2"]')
      .boundingBox())!;
    const right = (await timeline
      .locator('[data-clip="card-3"]')
      .boundingBox())!;
    await page.mouse.click(
      (left.x + left.width + right.x) / 2,
      left.y + left.height / 2,
      { button: "right" },
    );
    await expect(timeline.locator("[data-gap]")).toHaveCount(1);
    return menu(page, "Clip");
  };

  await (
    await openGap()
  )
    .getByRole("menuitem", { name: "Close gap", exact: true })
    .click();
  await expect.poll(starts).toEqual({ ...placed, "card-3": 270 });
  await page.keyboard.press("Control+z");
  await expect.poll(starts).toEqual(placed);

  // The gap the title plays across stays, and the title stays over it.
  await (
    await openGap()
  )
    .getByRole("menuitem", { name: "Close all gaps", exact: true })
    .click();
  await expect.poll(starts).toEqual({
    ...placed,
    "card-1": 120,
    title: 150,
    "card-2": 210,
    "card-3": 240,
  });
  await expect(page.getByText("Left 1 gap with clips on V2.")).toBeVisible();
  await page.keyboard.press("Control+z");
  await expect.poll(starts).toEqual(placed);

  // While this menu is open, a second editor lengthens the gap.
  const previous = await openGap();
  const current = TimelineViewSchema.parse(
    await (await request.get(`${url}/timeline`)).json(),
  );
  const moved = await request.post(`${url}/commands`, {
    data: {
      expectedRevision: current.revision,
      commands: [{ type: "move", clipIds: ["card-3"], by: 15 }],
    },
  });
  expect(moved.ok(), await moved.text()).toBe(true);
  await expect(timeline.locator("[data-gap]")).toHaveCount(0);
  await previous
    .getByRole("menuitem", { name: "Close gap", exact: true })
    .click();
  await expect(page.locator(".toast span")).toHaveText(
    "An agent changed those clips first.",
  );
  expect(await starts()).toEqual({ ...placed, "card-3": 345 });
});

test("the row under the pointer takes the backing, and the keys take it from there", async ({
  page,
  request,
}) => {
  const { timeline } = await open(page, request);
  const clips = menu(page, "Clip");
  await timeline.locator('[data-clip="picture"]').click({ button: "right" });
  await expect(clips).toBeVisible();
  const visible = (target: Locator) =>
    target.evaluate((element) => element.matches(":focus-visible"));
  const backing = (target: Locator) =>
    target.evaluate((element) => getComputedStyle(element, "::before").opacity);

  // The pointer highlights its row with the backing alone, not the keyboard's ring.
  const copy = row(clips, "editCopy");
  await copy.hover();
  await expect(copy).toBeFocused();
  expect(await visible(copy)).toBe(false);
  await expect.poll(() => backing(copy)).toBe("1");

  // An arrow moves the one highlight on, with the ring, though the pointer still rests on Copy.
  await page.keyboard.press("ArrowDown");
  await expect(copy).not.toBeFocused();
  const next = clips.locator("button:focus");
  expect(await visible(next)).toBe(true);
  await expect.poll(() => backing(copy)).toBe("0");
});

test("a group opens beside its row and stays open while the pointer crosses other rows to reach it", async ({
  page,
  request,
}) => {
  const { timeline, read, before } = await open(page, request);
  const clips = menu(page, "Clip");
  await timeline.locator('[data-clip="picture"]').click({ button: "right" });
  const look = group(clips, "Look");
  await look.hover();
  const rows = menu(page, "Look");
  await expect(rows).toBeVisible();
  await expect(look).toHaveAttribute("aria-expanded", "true");
  const parent = (await clips.boundingBox())!;
  const beside = (await rows.boundingBox())!;
  expect(beside.x).toBeGreaterThan(parent.x + parent.width - 16);

  // A slow diagonal from Look to the submenu's last row passes over the rows below Look.
  const from = (await look.boundingBox())!;
  const target = rows.getByRole("menuitem", { name: "Remove background" });
  const to = (await target.boundingBox())!;
  const start = { x: from.x + from.width - 40, y: from.y + from.height / 2 };
  const end = { x: to.x + 24, y: to.y + to.height / 2 };
  for (let step = 1; step <= 8; step++) {
    await page.mouse.move(
      start.x + ((end.x - start.x) * step) / 8,
      start.y + ((end.y - start.y) * step) / 8,
    );
    await page.waitForTimeout(40);
  }
  await expect(rows).toBeVisible();
  await target.click();
  await expect(clips).toBeHidden();
  await expect
    .poll(
      async () =>
        (await read()).clips.find((clip) => clip.id === "picture")?.background,
    )
    .toBeTruthy();
  await page.keyboard.press("Control+z");
  await expect.poll(read).toEqual(before);

  // A press outside while a group is about to open closes the menu with no submenu left behind.
  await timeline.locator('[data-clip="picture"]').click({ button: "right" });
  const pending = (await look.boundingBox())!;
  await page.mouse.move(pending.x + 20, pending.y + pending.height / 2);
  await page.mouse.click(5, 300);
  await page.waitForTimeout(400);
  await expect(rows).toBeHidden();

  // Resting on another row closes the submenu.
  await timeline.locator('[data-clip="picture"]').click({ button: "right" });
  await look.hover();
  await expect(rows).toBeVisible();
  await row(clips, "editCut").hover();
  await expect(rows).toBeHidden();
  await expect(clips).toBeVisible();
});

test("the ruler's menu acts where it was opened, and a marker's edits or removes it", async ({
  page,
  request,
}) => {
  const { read } = await open(page, request);
  const ruler = page.locator(".tl-ruler");
  const clock = page.getByRole("button", { name: /^Current time/ });
  const marks = menu(page, "Ruler");
  await expect(clock).toHaveText("00:00:00:00");
  await ruler.click({ button: "right", position: { x: 120, y: 10 } });
  await expect(marks).toBeVisible();
  await expect(clock).not.toHaveText("00:00:00:00");
  await expect(row(marks, "markResetInOut")).toBeDisabled();
  await row(marks, "markMarkerAdd").click();
  await expect.poll(async () => (await read()).markers.length).toBe(1);
  expect((await read()).markers[0]!.frame).toBeGreaterThan(0);

  const flag = page.locator(".tl-marker");
  await flag.click({ button: "right" });
  await menu(page, "Marker")
    .getByRole("menuitem", { name: "Edit marker" })
    .click();
  await page.getByRole("textbox", { name: "Marker name" }).fill("Hook");
  await page.keyboard.press("Enter");
  await expect(flag).toHaveText("Hook");
  await flag.focus();
  await page.keyboard.press("Shift+F10");
  await menu(page, "Marker")
    .getByRole("menuitem", { name: "Remove marker" })
    .click();
  await expect.poll(async () => (await read()).markers.length).toBe(0);
});

test("a locked clip opens its track menu without offering to lift the previous selection", async ({
  page,
  request,
}) => {
  const { timeline } = await open(page, request);
  const selected = timeline.locator("[data-clip].selected");
  const title = timeline.locator('[data-clip="title"]');
  await timeline.locator('[data-clip="picture"]').click();
  await expect(selected).toHaveCount(2);
  await timeline.getByRole("button", { name: "Lock V2", exact: true }).click();

  await title.click({ button: "right" });
  const track = menu(page, "Track V2");
  const lock = track.getByRole("menuitemcheckbox", {
    name: "Lock",
    exact: true,
  });
  await expect(lock).toHaveAttribute("aria-checked", "true");
  await expect(row(track, "editBackspace")).toHaveCount(0);
  await expect(selected).toHaveCount(2);

  await lock.click();
  await title.click({ button: "right" });
  await expect(row(menu(page, "Clip"), "editBackspace")).toBeEnabled();
  await expect(selected).toHaveCount(1);
  await expect(title).toHaveClass(/selected/);
});

test("the track menu presses the header's switches and returns focus to the header", async ({
  page,
  request,
}) => {
  const { read, before } = await open(page, request);
  const head = page.locator('.tl-head[data-row="0"]');
  const lock = head.getByRole("button", { name: "Lock V1", exact: true });
  const tracks = menu(page, "Track V1");

  await head.click({ button: "right", position: { x: 4, y: 4 } });
  await expect(
    tracks.getByRole("menuitemcheckbox", { name: "Lock", exact: true }),
  ).toHaveAttribute("aria-checked", "false");
  await tracks
    .getByRole("menuitemcheckbox", { name: "Lock", exact: true })
    .click();
  await expect(lock).toHaveAttribute("aria-pressed", "true");
  await head.click({ button: "right", position: { x: 4, y: 4 } });
  await expect(
    tracks.getByRole("menuitemcheckbox", { name: "Lock", exact: true }),
  ).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+z");
  await expect.poll(read).toEqual(before);
  await expect(lock).toHaveAttribute("aria-pressed", "false");

  // From the keyboard the menu hangs from the focused header and gives focus back on Escape.
  await lock.focus();
  await page.keyboard.press("Shift+F10");
  await expect(
    tracks.getByRole("menuitemcheckbox", { name: "Lock", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(tracks).toBeHidden();
  await expect(lock).toBeFocused();
  // Choosing a row returns focus too.
  await page.keyboard.press("ContextMenu");
  await page.keyboard.press("a");
  await expect(
    tracks.getByRole("menuitemcheckbox", { name: "Auto-select" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(
    head.getByRole("button", { name: "Auto-select V1" }),
  ).toHaveAttribute("aria-pressed", "false");
  await expect(lock).toBeFocused();
  await page.keyboard.press("Control+z");
  await expect.poll(read).toEqual(before);

  // Audio headers offer mute, solo and arm; density is the corner control's setting.
  await page
    .locator(".tl-head.audio")
    .first()
    .click({ button: "right", position: { x: 4, y: 4 } });
  const audio = menu(page, "Track A1");
  for (const name of ["Mute", "Solo", "Arm"])
    await expect(
      audio.getByRole("menuitemcheckbox", { name, exact: true }),
    ).toBeVisible();
  await (
    await openMenuGroup(page, "Height of all tracks")
  )
    .getByRole("menuitemradio", { name: "Compact" })
    .click();
  await expect(await menuRow(page, "More", "Compact tracks")).toHaveAttribute(
    "aria-checked",
    "true",
  );
});

test("the media menu places a file at the playhead, and the desktop reveals it", async ({
  page,
  request,
}) => {
  await page.addInitScript(() => {
    const revealed: string[] = [];
    Object.assign(window, {
      revealed,
      cutroomDesktop: {
        exportFile: async () => {},
        reveal: async (path: string) => void revealed.push(path),
      },
    });
  });
  const { project, read, before } = await open(page, request);
  const file = page.locator('.media-row[data-path="source.mp4"]');
  const media = menu(page, "source.mp4");
  await expect(file).toHaveAttribute("draggable", "true");
  await page.keyboard.press("End");

  await file.click({ button: "right" });
  await media.getByRole("menuitem", { name: "Overwrite at playhead" }).click();
  await expect
    .poll(async () =>
      (await read()).clips
        .filter((clip) => !before.clips.some((old) => old.id === clip.id))
        .map((clip) => [clip.kind, clip.track, clip.start, clip.src]),
    )
    .toEqual([
      // The playhead stops on the last frame, so the clip goes after it, at the end.
      ["video", 0, 360, "source.mp4"],
      ["audio", 1, 360, "source.mp4"],
    ]);
  await page.keyboard.press("Control+z");
  await expect.poll(read).toEqual(before);

  // From the keyboard: the focused row's menu, and focus back on the row.
  await file.focus();
  await page.keyboard.press("ContextMenu");
  await expect(
    media.getByRole("menuitem", { name: "Open in source viewer" }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(file).toBeFocused();
  await page.keyboard.press("Shift+F10");
  await page.keyboard.press("ArrowDown");
  await expect(
    media.getByRole("menuitem", { name: "Insert at playhead" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect
    .poll(async () => (await read()).clips.length)
    .toBe(before.clips.length + 2);
  await expect(file).toBeFocused();
  await page.keyboard.press("Control+z");
  await expect.poll(read).toEqual(before);

  await file.click({ button: "right" });
  await media.getByRole("menuitem", { name: "Reveal in folder" }).click();
  expect(await page.evaluate("revealed")).toEqual([
    join(project.path, "source.mp4"),
  ]);
});

test("a project tile's menu opens it, and a browser has no file manager to offer", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: `Tile menu ${Date.now()}` },
      })
    ).json(),
  );
  await page.goto("/");
  const tile = page.locator(".home-project").filter({
    has: page.locator(".home-name").getByText(project.name, { exact: true }),
  });
  const tiles = menu(page, project.name);

  await tile.focus();
  await page.keyboard.press("Shift+F10");
  await expect(
    tiles.getByRole("menuitem", { name: "Open", exact: true }),
  ).toBeFocused();
  // Reveal in folder is the desktop app's; a browser cannot open a file manager.
  await expect(tiles.getByRole("menuitem")).toHaveText([
    "Open",
    "RenameF2",
    "Duplicate",
    "Remove from list",
  ]);
  await page.keyboard.press("Escape");
  await expect(tiles).toBeHidden();
  await expect(tile).toBeFocused();
  await expect(page).toHaveURL(/\/$/);

  await tile.click({ button: "right" });
  await tiles.getByRole("menuitem", { name: "Open", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#project/${project.id}`));
});

test("F2 renames a project tile in place, and Remove from list keeps its folder", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: `Rename me ${Date.now()}` },
      })
    ).json(),
  );
  await page.goto("/");
  const tileNamed = (name: string) =>
    page.locator(".home-project").filter({
      has: page.locator(".home-name").getByText(name, { exact: true }),
    });
  await tileNamed(project.name).focus();
  await page.keyboard.press("F2");
  const field = page.getByRole("textbox", { name: "Project name" });
  await expect(field).toBeFocused();
  await field.fill("Discarded");
  await field.press("Escape");
  await expect(tileNamed(project.name)).toBeFocused();

  const renamed = `${project.name} v2`;
  await page.keyboard.press("F2");
  await field.fill(renamed);
  // On a busy machine a frame can run before the field gives way to the tile again.
  // Running frame callbacks at once forces that order on every run.
  const restoreFrames = await page.evaluateHandle(() => {
    const frame = window.requestAnimationFrame.bind(window);
    let early = false;
    window.requestAnimationFrame = (callback) => {
      if (early) return frame(callback);
      queueMicrotask(() => {
        early = true;
        try {
          callback(performance.now());
        } finally {
          early = false;
        }
      });
      return 0;
    };
    return () => {
      window.requestAnimationFrame = frame;
    };
  });
  await field.press("Enter");
  await expect(tileNamed(renamed)).toBeFocused();
  await restoreFrames.evaluate((restore) => restore());
  const saved = ProjectSchema.parse(
    await (await request.get(`/api/cutroom/projects/${project.id}`)).json(),
  );
  expect(saved).toMatchObject({ name: renamed, path: project.path });

  await tileNamed(renamed).click({ button: "right" });
  await menu(page, renamed)
    .getByRole("menuitem", { name: "Remove from list" })
    .click();
  await expect(page.getByRole("status")).toContainText(
    `Removed ${renamed}. Files stay in ${project.path}.`,
  );
  await expect(tileNamed(renamed)).toHaveCount(0);
  expect(existsSync(join(project.path, "index.html"))).toBe(true);
});

test("Duplicate puts a copy beside the project on Home and selects it", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: `Copy me ${Date.now()}` },
      })
    ).json(),
  );
  await page.goto("/");
  const tileNamed = (name: string) =>
    page.locator(".home-project").filter({
      has: page.locator(".home-name").getByText(name, { exact: true }),
    });
  await tileNamed(project.name).click({ button: "right" });
  await menu(page, project.name)
    .getByRole("menuitem", { name: "Duplicate" })
    .click();
  const copy = tileNamed(`${project.name} copy`);
  await expect(copy).toBeFocused();
  await expect(tileNamed(project.name)).toHaveCount(1);
  const path = await copy.getAttribute("title");
  expect(dirname(path!)).toBe(dirname(project.path));
  expect(existsSync(join(path!, "index.html"))).toBe(true);
});

test("a right-click on the picture picks the clip drawn there and opens its menu", async ({
  page,
  request,
}) => {
  const project = await createPositionProject(
    request,
    { name: "Picture menu", width: 640, height: 360, duration: 4 },
    `<!doctype html><html><head><style>
html,body{margin:0;background:#142039}
main{position:relative;width:640px;height:360px;overflow:hidden}
.clip{position:absolute}
#shot{inset:0;background:#24406b}
#title{left:60px;top:100px;width:200px;height:50px;background:#d9482b}
</style></head><body>
<main id="main" data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="4">
<div id="shot" class="clip" data-start="0" data-duration="4" data-track-index="0" data-label="Shot"></div>
<div id="title" class="clip" data-start="0" data-duration="4" data-track-index="1" data-label="Title"></div>
</main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  const box = (await page.locator(".edit-picture").boundingBox())!;
  const scale = box.width / 640;
  const enabled = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    ).timeline.clips.map((clip) => [clip.id, clip.enabled]);
  const clips = menu(page, "Clip");

  await page.mouse.click(box.x + 100 * scale, box.y + 120 * scale, {
    button: "right",
  });
  await expect(clips).toBeVisible();
  await expect(page.locator('[data-clip="title"]')).toHaveClass(/selected/);
  await row(clips, "editClipEnabled").click();
  await expect.poll(enabled).toEqual([
    ["shot", true],
    ["title", false],
  ]);
  await page.keyboard.press("Control+z");
  await expect.poll(enabled).toEqual([
    ["shot", true],
    ["title", true],
  ]);

  // Low on the timeline the menu opens upward, and it still grows from the pointer.
  const lane = (await page
    .locator('.tl-lanes [data-clip="shot"]')
    .boundingBox())!;
  const low = { x: lane.x + 20, y: lane.y + lane.height - 4 };
  await page.mouse.click(low.x, low.y, { button: "right" });
  const opened = page.getByRole("menu");
  await expect(opened).toBeVisible();
  const origin = await opened.evaluate(async (element) => {
    await Promise.all(
      element.getAnimations().map((animation) => animation.finished),
    );
    const { left, top, bottom } = element.getBoundingClientRect();
    const [x = 0, y = 0] = getComputedStyle(element)
      .transformOrigin.split(" ")
      .map(parseFloat);
    return { x: left + x, y: top + y, bottom };
  });
  expect(origin.bottom).toBeLessThanOrEqual(low.y + 1);
  expect(origin.x).toBeCloseTo(low.x, 0);
  expect(origin.y).toBeCloseTo(low.y, 0);
  await page.keyboard.press("Escape");
  await expect(opened).toBeHidden();
});

test("Ctrl+Alt+K lists every binding from the keymap, searchable, and closes with Escape", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Shortcut sheet" },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  await expect(
    page.getByRole("toolbar", { name: "Transport", exact: true }),
  ).toBeVisible();
  const sheet = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  const binding = (action: Action) =>
    sheet
      .getByRole("option")
      .filter({ has: page.getByText(keymap[action].label, { exact: true }) })
      .locator("kbd");

  // Shift+/ is a different shortcut and stays unchanged.
  await page.keyboard.press("Shift+?");
  await expect(sheet).toBeHidden();
  await page.keyboard.press("Control+Alt+k");
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole("option")).toHaveCount(
    Object.keys(keymap).length,
  );
  await expect(binding("editDelete")).toHaveText(["Shift+X", "Delete"]);
  await expect(
    sheet.getByRole("group", { name: "Edit" }).getByRole("option").first(),
  ).toContainText(keymap.editCopy.label);

  // The search field has focus, so typing filters and never runs a shortcut.
  await page.keyboard.type("ripple");
  await expect(sheet.getByRole("option")).toContainText([
    keymap.trimRippleStartToPlayhead.label,
    keymap.trimRippleEndToPlayhead.label,
    keymap.editDelete.label,
  ]);
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();

  // Settings leads to the same sheet.
  await (await menuRow(page, "Project", "Settings")).click();
  await page
    .getByRole("button", { name: keymap.resolveCustomizedActions.label })
    .click();
  await expect(sheet).toBeVisible();
});
