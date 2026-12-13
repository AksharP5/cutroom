import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { keymap } from "../src/client/keymap";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";

test("an action found by name in the shortcut sheet runs on the timeline with Enter", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Run from the sheet" },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  await expect(timeline.locator("[data-clip]")).toHaveCount(3);
  await page.keyboard.press("Control+4");
  await expect(timeline).toBeFocused();
  await page.keyboard.press("Shift+ArrowRight");
  await expect(page.getByRole("button", { name: /^Current time/ })).toHaveText(
    "00:00:01:00",
  );

  await page.keyboard.press("Control+Alt+k");
  const sheet = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  const search = sheet.getByRole("searchbox", { name: "Search shortcuts" });
  await expect(search).toBeFocused();
  await page.keyboard.type("ripple");
  const highlighted = sheet.getByRole("option", { selected: true });
  await expect(highlighted).toContainText(
    keymap.trimRippleStartToPlayhead.label,
  );
  await expect(search).toHaveAttribute(
    "aria-activedescendant",
    (await highlighted.getAttribute("id"))!,
  );
  // Down and Up walk the matches while the search field keeps the keys.
  await page.keyboard.press("ArrowDown");
  await expect(highlighted).toContainText(keymap.trimRippleEndToPlayhead.label);
  await page.keyboard.press("ArrowUp");
  await expect(highlighted).toContainText(
    keymap.trimRippleStartToPlayhead.label,
  );
  await expect(search).toBeFocused();

  // An Enter or arrow that confirms or steers an input method composition leaves the sheet alone.
  for (const key of ["Enter", "ArrowDown"])
    for (const composing of [{ isComposing: true }, { keyCode: 229 }])
      await search.evaluate(
        (field, { key, composing }) => {
          const event = new KeyboardEvent("keydown", {
            key,
            bubbles: true,
            cancelable: true,
            isComposing: composing.isComposing,
          });
          if (composing.keyCode)
            Object.defineProperty(event, "keyCode", {
              value: composing.keyCode,
            });
          field.dispatchEvent(event);
        },
        { key, composing },
      );
  await expect(sheet).toBeVisible();
  await expect(highlighted).toContainText(
    keymap.trimRippleStartToPlayhead.label,
  );

  await page.keyboard.press("Enter");
  await expect(sheet).toBeHidden();
  await expect(timeline).toBeFocused();
  await expect
    .poll(async () =>
      [
        ...(await readFile(join(project.path, "index.html"), "utf8")).matchAll(
          /class="[^"]*\bclip\b[^"]*"[^>]*data-duration="([^"]+)"/g,
        ),
      ].map((match) => match[1]),
    )
    .toEqual(["11", "11", "11"]);
});

test("on Home an edit action is listed but cannot be highlighted or run", async ({
  page,
}) => {
  await page.goto("/");
  await expect(
    page.getByRole("button", { name: "New project", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Control+Alt+k");
  const sheet = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await page.keyboard.type("ripple delete");
  const row = sheet.getByRole("option", { name: keymap.editDelete.label });
  await expect(row).toHaveAttribute("aria-disabled", "true");
  await expect(row).toHaveAttribute("aria-selected", "false");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole("option", { selected: true })).toHaveCount(0);
});
