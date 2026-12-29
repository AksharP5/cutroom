import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";

const title = (id: string, start: number, left: number, words: string) =>
  `<div id="${id}" data-start="${start}" data-duration="2" data-track-index="1" style="position: absolute; left: ${left}px; top: 100px; font-size: 40px; white-space: nowrap">${words}</div>`;

test("Export points out cut-off text and an empty stretch, and jumps to them", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Picture check" },
      })
    ).json(),
  );
  const source = (left: number, duration: number) =>
    `<!doctype html><html><body><main data-composition-id="main" data-fps="30" data-width="640" data-height="360" data-duration="6" data-no-timeline>
${title("fine", 0, 40, "In the frame")}
${title("cut", 4, left, "Off the side")}
<div id="hold" data-start="2" data-duration="${duration}" data-track-index="0">Held</div>
</main></body></html>`;
  const index = join(project.path, "index.html");
  await writeFile(index, source(560, 1));

  await page.goto(`/#project/${project.id}`);
  await page.locator(".edit-stage[data-preview-ready]").waitFor();
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  const problems = dialog.getByText("2 things to check on screen");
  await problems.click();
  await expect(dialog.getByRole("listitem")).toHaveText([
    /00:00:03:00Nothing is on screen for 30 frames\.$/,
    /00:00:05:00"Off the side" runs past the right edge by \d+ px\.$/,
  ]);
  await dialog.getByRole("button", { name: "00:00:05:00" }).click();
  await expect(dialog).toBeHidden();
  await expect(
    page.getByRole("button", { name: /^Current time/ }),
  ).toContainText("00:00:05:00");

  // Fixed, the list goes away without reopening the project.
  await writeFile(index, source(40, 2));
  const checked = page.waitForResponse(
    async (response) =>
      response.url().includes("/picture-check") &&
      response.ok() &&
      (await response.json()).problems.length === 0,
  );
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await checked;
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("to check on screen")).toHaveCount(0);
});
