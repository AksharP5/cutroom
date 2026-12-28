import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import type { APIRequestContext } from "@playwright/test";
import { expect, openAgentEdits, test } from "./fixtures";

/** A project of cards on V1, each `[id, start, duration]` in seconds, and a way to read its timeline. */
async function cardProject(
  request: APIRequestContext,
  cards: readonly (readonly [string, number, number])[],
) {
  const duration = Math.max(
    ...cards.map(([, start, length]) => start + length),
  );
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Agent spans", duration },
      })
    ).json(),
  );
  await writeFile(
    join(project.path, "index.html"),
    `<main data-composition-id="main" data-fps="30" data-duration="${duration}">${cards
      .map(
        ([id, start, length]) =>
          `<div id="${id}" class="clip" data-start="${start}" data-duration="${length}" data-track-index="0">${id}</div>`,
      )
      .join("")}</main>`,
  );
  const read = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    );
  return { project, read };
}

/** An MCP agent retitles `clipIds` in one batch labelled "Retitle the cards". */
async function agentRetitle(
  baseURL: string,
  projectId: string,
  revision: string,
  clipIds: readonly string[],
) {
  const client = new Client({ name: "agent-spans-test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
      requestInit: { headers: { origin: baseURL } },
    }),
  );
  try {
    const edited = await client.callTool({
      name: "timeline_edit",
      arguments: {
        projectId,
        expectedRevision: revision,
        label: "Retitle the cards",
        commands: clipIds.map((clipId) => ({
          type: "setClip",
          clipId,
          text: clipId.toUpperCase(),
        })),
      },
    });
    expect(edited.isError, JSON.stringify(edited.content)).not.toBe(true);
  } finally {
    await client.close();
  }
}

test("an agent edit shows while its author is loading and can still be undone from the notice", async ({
  page,
  request,
  baseURL,
}) => {
  const { project, read } = await cardProject(request, [["intro", 0, 10]]);
  await page.goto(`/#project/${project.id}`);
  const label = page.locator('[data-clip-label="intro"]');
  await expect(label).toContainText("intro");
  const details = Promise.withResolvers<void>();
  await page.route(
    `**/projects/${project.id}/review/changes`,
    async (route) => {
      await details.promise;
      await route.continue();
    },
  );
  try {
    await agentRetitle(baseURL!, project.id, (await read()).revision, [
      "intro",
    ]);
    await expect(label).toContainText("INTRO");
    await expect(page.locator("[data-agent-span]")).toHaveCount(0);
  } finally {
    details.resolve();
  }
  await page.locator(".toast").getByRole("button", { name: /^Undo/ }).click();
  await expect(label).toContainText("intro");
});

test("agent work shows as one ruler span per run of changed clips, and Show reveals it without moving the playhead", async ({
  page,
  request,
  baseURL,
}, info) => {
  const { project, read } = await cardProject(
    request,
    ["a", "b", "c", "d", "e"].map((id, index) => [id, index * 10, 10]),
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="a"]')).toBeVisible();
  // Zoomed in on the opening seconds, so the agent's work lands off screen.
  for (let step = 0; step < 6; step++)
    await page.keyboard.press("Control+Equal");
  const time = page.getByRole("button", { name: /^Current time/ });
  const playhead = (await time.textContent()) ?? "";
  await agentRetitle(baseURL!, project.id, (await read()).revision, [
    "b",
    "d",
    "e",
  ]);
  // c sits between b and d untouched, so it splits the work into two spans.
  await expect
    .poll(async () => (await read()).agentChanges?.toSorted())
    .toEqual(["b", "d", "e"]);
  const toast = page.locator(".toast");
  await toast.getByRole("button", { name: "Show", exact: true }).click();
  const first = page.locator('[data-agent-span="b"]');
  await expect(first).toBeInViewport();
  await expect(time).toHaveText(playhead);
  await page.screenshot({ path: info.outputPath("span-shown.png") });
  await expect(first).toHaveCount(0);
  await openAgentEdits(page);
  await first.hover();
  await expect(first).toHaveAttribute(
    "title",
    "Retitle the cards. Video 1. 1 clip",
  );
  // A still click on a span moves the playhead like any press on the ruler, and opens the span.
  await first.click();
  await expect(time).not.toHaveText(playhead);
  const changes = page.locator(".inspector-history");
  await expect(changes).toContainText("Retitle the cards");
  await expect(
    changes.getByRole("button", { name: "Clear mark" }),
  ).toBeVisible();
  await page.keyboard.press("Control+Minus");
  await page.keyboard.press("Shift+z");
  await expect(page.locator("[data-agent-span]")).toHaveCount(2);
  await expect(page.locator('[data-agent-span="d e"]')).toBeVisible();
  await expect(page.locator('[data-agent-span~="c"]')).toHaveCount(0);

  // Clicking the pass cycles, but its time always takes you back to the first card.
  const passes = page.getByRole("list", { name: "Agent changes" });
  const start = passes.getByRole("button", {
    name: "Go to first change at 00:00:10:00",
  });
  await start.click();
  await expect(time).toHaveText("00:00:10:00");
  await passes.getByRole("button", { name: /^Retitle the cards/ }).click();
  await expect(time).toHaveText("00:00:30:00");
  await start.click();
  await expect(time).toHaveText("00:00:10:00");
});

test("a narrow span shows as a dot, and a drag from it scrubs without opening it", async ({
  page,
  request,
  baseURL,
}) => {
  // At Fit, one second of a ten-minute timeline is a couple of pixels.
  const { project, read } = await cardProject(request, [
    ["a", 0, 300],
    ["b", 300, 1],
    ["c", 301, 299],
  ]);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="a"]')).toBeVisible();
  await agentRetitle(baseURL!, project.id, (await read()).revision, ["b"]);
  await openAgentEdits(page);
  const tick = page.locator('[data-agent-span="b"]');
  await expect(tick).toHaveClass(/\btick\b/);
  const box = (await tick.boundingBox())!;
  const time = page.getByRole("button", { name: /^Current time/ });
  // Nothing selected, the inspector shows the project; the opened span selects b.
  const clip = page.locator(".inspector-clip");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2, {
    steps: 6,
  });
  await page.mouse.up();
  // Sixty pixels right of five minutes at Fit is many seconds later.
  await expect(time).toHaveText(/^00:05:[1-5]\d:/);
  await expect(clip).toHaveCount(0);
  await tick.click();
  await expect(time).toHaveText(/^00:(04:59|05:00):/);
  await expect(clip).toBeVisible();
  await expect(page.locator(".inspector-history")).toContainText(
    "Retitle the cards",
  );
});

test("an agent ripple delete marks a single tick at the cut point instead of spanning every shifted clip", async ({
  page,
  request,
  baseURL,
}) => {
  const { project, read } = await cardProject(
    request,
    ["a", "b", "c", "d", "e", "f", "g", "h"].map((id, index) => [
      id,
      index * 10,
      10,
    ]),
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="a"]')).toBeVisible();

  const before = await read();
  const response = await request.post(
    `/api/cutroom/projects/${project.id}/commands`,
    {
      headers: {
        "x-cutroom-agent": "external",
        origin: baseURL!,
      },
      data: {
        expectedRevision: before.revision,
        label: "Ripple delete b, c, d",
        commands: [{ type: "remove", clipIds: ["b", "c", "d"], ripple: true }],
      },
    },
  );
  expect(response.ok()).toBe(true);

  await openAgentEdits(page);
  const tick = page.locator('[data-agent-span="frame:300"]');
  await expect(tick).toBeVisible();
  await expect(tick).toHaveClass(/\btick\b/);
  await expect(page.locator("[data-agent-span]")).toHaveCount(1);
  const inspector = page.getByRole("button", {
    name: "Inspector",
    exact: true,
  });
  await inspector.click();
  await page.locator('[data-clip="a"]').click();
  const selection = page.locator('[data-clip-outline="a"]');
  await expect(selection).toBeVisible();
  const clock = page.getByRole("button", { name: /^Current time/ });
  await tick.click();
  await expect(selection).toBeVisible();
  await expect(inspector).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Home");
  await expect(clock).toHaveText("00:00:00:00");
  await tick.press("Enter");
  await expect(clock).toHaveText("00:00:10:00");
  await expect(selection).toBeVisible();
  const shortened = await request.post(
    `/api/cutroom/projects/${project.id}/commands`,
    {
      headers: { origin: baseURL! },
      data: {
        expectedRevision: (await read()).revision,
        commands: [{ type: "removeRange", from: 0, to: 60, ripple: true }],
      },
    },
  );
  expect(shortened.ok()).toBe(true);
  await expect(page.locator('[data-agent-span="frame:240"]')).toBeVisible();
  await expect(tick).toHaveCount(0);
});
