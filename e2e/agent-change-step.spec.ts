import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { expect, openAgentEdits, test } from "./fixtures";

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
  await expect(page.locator('[data-clip="j"]')).toHaveCount(0);
  await expect(page.locator("[data-agent-span]")).toHaveCount(0);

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
    await expect(page.locator("[data-agent-span]")).toHaveCount(1);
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

test("a cut mark says what it took out, close cuts draw as one with a count, and stepping still visits each", async ({
  page,
  request,
  baseURL,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Cut mark detail" },
      })
    ).json(),
  );
  execFileSync("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=320x180:r=30"],
    ...["-f", "lavfi", "-i", "sine=frequency=440", "-t", "20"],
    ...["-c:v", "libvpx", "-pix_fmt", "yuv420p", "-c:a", "libopus"],
    join(project.path, "talk.webm"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    '<main data-composition-id="main" data-width="320" data-height="180" data-fps="30" data-duration="20"><video id="talk" class="clip" src="talk.webm" data-start="0" data-duration="20" data-media-start="0" data-track-index="0"></video></main>',
  );
  const base = `/api/cutroom/projects/${project.id}`;
  // A word each second, 0.4 s long; the fifth is the filler.
  const imported = await request.post(`${base}/transcripts/import`, {
    data: {
      mediaPath: "talk.webm",
      words: Array.from({ length: 20 }, (_, index) => ({
        id: `w${index}`,
        text: index === 4 ? "um," : `word${index}`,
        start: index,
        end: index + 0.4,
      })),
    },
  });
  expect(imported.ok(), await imported.text()).toBe(true);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="talk"]')).toBeVisible();
  const { revision } = TimelineViewSchema.parse(
    await (await request.get(`${base}/timeline`)).json(),
  );
  // The filler, a pause, and four frames on, a cut into the next word.
  const response = await request.post(`${base}/commands`, {
    headers: { "x-cutroom-agent": "external", origin: baseURL! },
    data: {
      expectedRevision: revision,
      label: "Cut every pause",
      commands: [
        {
          type: "removeRanges",
          ripple: true,
          ranges: [
            { from: 120, to: 132 },
            { from: 312, to: 324 },
            { from: 328, to: 340 },
          ],
        },
      ],
    },
  });
  expect(response.ok(), await response.text()).toBe(true);

  await openAgentEdits(page);
  // The cuts close at 120, 300 and 304. At Fit the last two marks have overlapping hit areas.
  const filler = page.locator('[data-agent-span="frame:120"]');
  await expect(filler).toHaveAttribute(
    "title",
    'Cut every pause · 0.4 s · "um,"',
  );
  const pauses = page.locator('[data-agent-span="frame:300"]');
  await expect(pauses).toHaveAttribute(
    "title",
    "Cut every pause · 2 cuts · 0.8 s",
  );
  await expect(page.locator('[data-agent-span="frame:304"]')).toHaveCount(0);

  const time = page.getByRole("button", { name: /^Current time/ });
  await page.keyboard.press("Home");
  await expect(time).toHaveText("00:00:00:00");
  for (const at of ["00:00:04:00", "00:00:10:00", "00:00:10:04"]) {
    await page.keyboard.press("Alt+'");
    await expect(time).toHaveText(at);
  }

  // Zoomed in, the two cuts draw apart, each with its own length and words.
  for (let step = 0; step < 6; step++) await page.keyboard.press("Control+=");
  await expect(pauses).toHaveAttribute("title", "Cut every pause · 0.4 s");
  await expect(page.locator('[data-agent-span="frame:304"]')).toHaveAttribute(
    "title",
    'Cut every pause · 0.4 s · "word11"',
  );
});
