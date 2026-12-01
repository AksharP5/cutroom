import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";

test("agent work shows as one ruler span per run of changed clips, and Show reveals it without moving the playhead", async ({
  page,
  request,
  baseURL,
}, info) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Agent spans", duration: 50 },
      })
    ).json(),
  );
  const cards = ["a", "b", "c", "d", "e"]
    .map(
      (id, index) =>
        `<div id="${id}" class="clip" data-start="${index * 10}" data-duration="10" data-track-index="0">${id}</div>`,
    )
    .join("");
  await writeFile(
    join(project.path, "index.html"),
    `<main data-composition-id="main" data-fps="30" data-duration="50">${cards}</main>`,
  );
  const base = `/api/cutroom/projects/${project.id}`;
  const read = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${base}/timeline`)).json(),
    );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="a"]')).toBeVisible();
  // Zoomed in on the opening seconds, so the agent's work lands off screen.
  for (let step = 0; step < 6; step++)
    await page.getByRole("button", { name: "Zoom in" }).click();
  const time = page.getByRole("button", { name: /^Current time/ });
  const playhead = (await time.textContent()) ?? "";
  const client = new Client({ name: "agent-spans-test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
      requestInit: { headers: { origin: baseURL! } },
    }),
  );
  try {
    const edited = await client.callTool({
      name: "timeline_edit",
      arguments: {
        projectId: project.id,
        expectedRevision: (await read()).revision,
        label: "Retitle the cards",
        commands: ["b", "d", "e"].map((clipId) => ({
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
  await first.click();
  const changes = page.locator(".inspector-history");
  await expect(changes).toContainText("Retitle the cards");
  await expect(changes.getByRole("button", { name: "Accept" })).toBeVisible();
  await page.getByRole("button", { name: "Zoom out" }).click();
  await page.keyboard.press("Shift+z");
  await expect(page.locator("[data-agent-span]")).toHaveCount(2);
  await expect(page.locator('[data-agent-span="d e"]')).toBeVisible();
  await expect(page.locator('[data-agent-span~="c"]')).toHaveCount(0);
});
