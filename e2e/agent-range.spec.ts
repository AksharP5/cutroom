import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { agentTurnSchema } from "../src/shared/agent";
import type { AgentSession } from "../src/shared/agent";
import { ProjectSchema } from "../src/shared/project";
import { agentPrompt } from "../src/server/agents/runtime";
import { expect, test } from "./fixtures";

test("a message carries the In and Out marks inside its context, and none without marks", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Agent range" },
      })
    ).json(),
  );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body><main data-composition-id="main" data-fps="30" data-width="1920" data-height="1080" data-duration="8">
    <div id="shot" class="clip" data-start="0" data-duration="8" data-track-index="0">Shot</div>
  </main></body></html>`,
  );
  await page.route("**/api/cutroom/agents/capabilities?**", (route) =>
    route.fulfill({
      json: {
        provider: "codex",
        available: true,
        skills: [],
        mcpServers: [],
        models: [{ id: "model-a", name: "Model A", isDefault: true }],
      },
    }),
  );
  const session: AgentSession = {
    id: crypto.randomUUID(),
    projectId: project.id,
    provider: "codex",
    model: "model-a",
    title: "Range",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: "idle",
    messages: [],
  };
  await page.route("**/api/cutroom/agents/sessions?**", (route) =>
    route.fulfill({ json: { sessions: [session] } }),
  );
  await page.route(
    `**/api/cutroom/agents/sessions/${session.id}/events`,
    (route) =>
      route.fulfill({
        contentType: "text/event-stream",
        body: `data: ${JSON.stringify({ seq: 0, event: { type: "snapshot", session } })}\n\n`,
      }),
  );
  const prompts: string[] = [];
  await page.route(
    `**/api/cutroom/agents/sessions/${session.id}/turns`,
    async (route) => {
      prompts.push(
        agentPrompt(agentTurnSchema.parse(route.request().postDataJSON())),
      );
      await route.fulfill({ status: 202, json: session });
    },
  );
  const send = async (text: string) => {
    const sent = prompts.length;
    await page.getByLabel("Message your agent").fill(text);
    await page
      .getByRole("button", { name: "Send message", exact: true })
      .click();
    await expect.poll(() => prompts.length).toBe(sent + 1);
    const block = prompts[sent].match(
      /<cutroom-context>\n([\s\S]*)\n<\/cutroom-context>/,
    );
    expect(block).not.toBeNull();
    return JSON.parse(block?.[1] ?? "").editor;
  };
  const seek = async (time: string) => {
    await page.getByRole("button", { name: /^Current time/ }).click();
    await page.getByLabel("Go to time").pressSequentially(time);
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("button", { name: /^Current time/ }),
    ).toHaveText(`00:00:${time.slice(0, 2)}:${time.slice(2)}`);
  };

  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="shot"]')).toBeVisible();
  expect(await send("Tighten the whole thing")).not.toHaveProperty("range");

  await seek("0200");
  await page.keyboard.press("i");
  expect(await send("Tighten from here")).toMatchObject({
    range: { in: 2, out: null },
  });

  await seek("0414");
  await page.keyboard.press("o");
  expect(await send("Tighten this section")).toMatchObject({
    range: { in: 2, out: 4.5 },
  });
});
