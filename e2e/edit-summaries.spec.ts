import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { toolCalls } from "../src/server/agents/runtime";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { agentTurn, playSession } from "./agent-turn";
import { expect, test } from "./fixtures";

test("Review and chat keep factual outcomes beside literal agent labels, one row per pass", async ({
  page,
  request,
  baseURL,
}, info) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Factual edit summaries", duration: 2 },
      })
    ).json(),
  );
  await writeFile(
    join(project.path, "index.html"),
    '<main data-composition-id="main" data-fps="30" data-duration="2"><div id="card" class="clip" data-label="Card" data-start="0" data-duration="2">Title</div></main>',
  );
  const base = `/api/cutroom/projects/${project.id}`;
  const read = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${base}/timeline?clipEdits=1`)).json(),
    );
  const client = new Client({ name: "edit-summary-test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
      requestInit: { headers: { origin: baseURL! } },
    }),
  );
  try {
    const label = "<img src=x onerror=alert(1)> Accepted by owner";
    const factual = `Extended Card by 1 s; Agent label: "${label}"`;
    const calls = toolCalls(project.path);
    const messages = [];
    for (const to of [90, 120]) {
      const input = {
        projectId: project.id,
        expectedRevision: (await read()).revision,
        commands: [{ type: "trim", clipId: "card", edge: "end", to }],
        label,
      };
      const result = await client.callTool({
        name: "timeline_edit",
        arguments: input,
      });
      expect(result.isError).not.toBe(true);
      const id = `trim-${to}`;
      calls.start(id, "mcp__cutroom_studio__timeline_edit", input, "Card");
      messages.push(calls.finish(id, JSON.stringify(result), false));
    }
    const turn = agentTurn(project.id);
    await playSession(page, [turn.session([turn.ask, ...messages], "idle")]);
    await page.goto(`/#project/${project.id}`);
    await page.getByRole("button", { name: "Agent", exact: true }).click();
    await page
      .getByRole("group", { name: "Agent steps" })
      .getByRole("button")
      .click();
    await expect(page.locator(".chat-tool summary")).toHaveText([
      factual,
      factual,
    ]);
    expect(
      await page
        .locator(".chat-tool summary img, .chat-tool summary script")
        .count(),
    ).toBe(0);
    await page.getByRole("button", { name: "Review", exact: true }).click();
    const rows = page.getByRole("list", { name: "Agent changes" });
    // Each of the two passes is its own row, titled by the agent's words as text, with the outcome.
    await expect(rows.getByRole("listitem")).toHaveCount(2);
    for (const row of await rows.getByRole("listitem").all()) {
      await expect(row.locator(".inspector-change-text")).toHaveText(label);
      await expect(row).toContainText("Extended Card by 1 s");
    }
    await expect(
      page.getByRole("button", { name: "Accept all agent changes" }),
    ).toBeVisible();
    expect(await rows.locator("img,script").count()).toBe(0);
    expect((await read()).clipEdits?.every((edit) => !edit.accepted)).toBe(
      true,
    );
    await page.screenshot({ path: info.outputPath("attributed-labels.png") });

    await page
      .getByRole("button", { name: "Accept all agent changes" })
      .click();
    await page.mouse.move(0, 0);
    await expect(rows).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Accept all agent changes" }),
    ).toHaveCount(0);
  } finally {
    await client.close();
  }
});

test("an agent's change row leads the inspector under its own label and keeps the agent's name once accepted", async ({
  page,
  request,
  baseURL,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Agent change rows", duration: 4 },
      })
    ).json(),
  );
  await writeFile(
    join(project.path, "index.html"),
    '<main data-composition-id="main" data-fps="30" data-duration="4"><div id="card" class="clip" data-label="Card" data-start="0" data-duration="2">Title</div><div id="end" class="clip" data-label="End" data-start="2" data-duration="2">End</div></main>',
  );
  const base = `/api/cutroom/projects/${project.id}`;
  const client = new Client({ name: "Checkpoint", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
      requestInit: { headers: { origin: baseURL! } },
    }),
  );
  try {
    const { revision } = TimelineViewSchema.parse(
      await (await request.get(`${base}/timeline`)).json(),
    );
    const result = await client.callTool({
      name: "timeline_edit",
      arguments: {
        projectId: project.id,
        expectedRevision: revision,
        label: "Tighten the open",
        commands: [
          { type: "trim", clipId: "card", edge: "end", to: 45 },
          { type: "trim", clipId: "end", edge: "end", to: 105 },
        ],
      },
    });
    expect(result.isError).not.toBe(true);
  } finally {
    await client.close();
  }
  await page.goto(`/#project/${project.id}`);
  await page.locator('[data-clip="card"]').click();
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  const changes = inspector.locator(".inspector-history");
  const row = changes.getByRole("listitem").first();
  await expect(row.locator(".inspector-change-text")).toHaveText(
    "Tighten the open",
  );
  await expect(row.locator(".inspector-change-detail")).toHaveText(
    /^Checkpoint: Shortened Card/,
  );
  // Pending agent work is the first section, ahead of the clip's fields.
  await expect(
    inspector.locator(".inspector-content > .inspector-section").first(),
  ).toHaveClass(/inspector-history/);
  // The pointer leaves the moment the hovered Accept button disappears, before the browser
  // re-hovers what replaced it. A missed leave here once kept history pinned above the fields.
  const left = Promise.withResolvers<void>();
  await page.exposeBinding("acceptGone", () =>
    page.mouse.move(10, 10).then(left.resolve),
  );
  const accept = row.getByRole("button", { name: "Accept", exact: true });
  await accept.evaluate((button) => {
    new MutationObserver((_, observer) => {
      if (button.isConnected) return;
      observer.disconnect();
      void (
        window as unknown as { acceptGone: () => Promise<void> }
      ).acceptGone();
      // Busy the main thread so the move arrives before the next frame's hover update.
      const until = performance.now() + 150;
      while (performance.now() < until);
    }).observe(document.body, { childList: true, subtree: true });
  });
  await accept.click();
  await expect(row).not.toHaveAttribute("data-pending");
  await expect(row.getByRole("button", { name: "Accept" })).toHaveCount(0);
  await expect(row.locator(".inspector-change-detail")).toHaveText(
    /^Checkpoint: Shortened Card/,
  );
  await left.promise;
  // Reviewed history goes back to the end once the pointer leaves the inspector.
  await expect(
    inspector.locator(".inspector-content > .inspector-section").last(),
  ).toHaveClass(/inspector-history/);
});
