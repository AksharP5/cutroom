import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";

test("Alt+' and Alt+; visit every agent span and cut mark forward and back, without wrapping or changing the selection", async ({
  page,
  request,
  baseURL,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Agent change step", duration: 100 },
      })
    ).json(),
  );
  const ids = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
  await writeFile(
    join(project.path, "index.html"),
    `<main data-composition-id="main" data-fps="30" data-duration="100">${ids
      .map(
        (id, index) =>
          `<div id="${id}" class="clip" data-start="${index * 10}" data-duration="10" data-track-index="0">${id}</div>`,
      )
      .join("")}</main>`,
  );
  const base = `/api/cutroom/projects/${project.id}`;
  const agentEdit = async (
    label: string,
    commands: Record<string, unknown>[],
  ) => {
    const { revision } = TimelineViewSchema.parse(
      await (await request.get(`${base}/timeline`)).json(),
    );
    const response = await request.post(`${base}/commands`, {
      headers: { "x-cutroom-agent": "external", origin: baseURL! },
      data: { expectedRevision: revision, label, commands },
    });
    expect(response.ok(), await response.text()).toBe(true);
  };
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="a"]')).toBeVisible();
  await agentEdit(
    "Retitle",
    ["b", "c", "g"].map((clipId) => ({
      type: "setClip",
      clipId,
      text: clipId.toUpperCase(),
    })),
  );
  // e's ripple leaves a cut mark at 40 s and moves g to 50 s.
  await agentEdit("Cut e", [{ type: "remove", clipIds: ["e"], ripple: true }]);
  // Cutting the last clip marks the frame just past the new end.
  await agentEdit("Cut j", [{ type: "remove", clipIds: ["j"], ripple: true }]);
  await expect(page.locator("[data-agent-span]")).toHaveCount(4);

  await page.locator('[data-clip="a"]').click();
  const selected = page.locator('[data-clip-outline="a"]');
  await expect(selected).toBeVisible();
  await page.keyboard.press("Home");
  const time = page.getByRole("button", { name: /^Current time/ });
  await expect(time).toHaveText("00:00:00:00");
  const toast = page.locator(".toast");
  const visit = async (key: string, at: string, span: string) => {
    await page.keyboard.press(key);
    await expect(time).toHaveText(at);
    await expect(page.locator(`[data-agent-span="${span}"]`)).toHaveClass(
      /\bshown\b/,
    );
  };

  await visit("Alt+'", "00:00:10:00", "b c");
  await visit("Alt+'", "00:00:40:00", "frame:1200");
  await visit("Alt+'", "00:00:50:00", "g");
  await visit("Alt+'", "00:01:19:29", "frame:2400");
  await page.keyboard.press("Alt+'");
  await expect(toast).toContainText("No agent change after the playhead.");
  await expect(time).toHaveText("00:01:19:29");

  await visit("Alt+;", "00:00:50:00", "g");
  await visit("Alt+;", "00:00:40:00", "frame:1200");
  await visit("Alt+;", "00:00:10:00", "b c");
  await page.keyboard.press("Alt+;");
  await expect(toast).toContainText("No agent change before the playhead.");
  await expect(time).toHaveText("00:00:10:00");
  await expect(selected).toBeVisible();
});
