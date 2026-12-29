import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { routeEvents, snapshotEvent } from "./event-stream";
import { expect, test } from "./fixtures";
import { ProjectSchema } from "../src/shared/project";
import { agentTurnSchema } from "../src/shared/agent";
import type { AgentSession } from "../src/shared/agent";
import { agentTurn, playSession } from "./agent-turn";

test("A message carries the selected clip and open composition, and the selection route names it", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Agent selection" },
      })
    ).json(),
  );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body><main data-composition-id="main" data-fps="30" data-width="1920" data-height="1080" data-duration="8">
    <div id="headline" class="clip" data-label="Headline" data-start="1" data-duration="3" data-track-index="0">Hello</div>
    <div id="card" class="clip" data-start="4" data-duration="2" data-track-index="1">Card</div>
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
    title: "Selection",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: "idle",
    messages: [],
  };
  await page.route("**/api/cutroom/agents/sessions?**", (route) =>
    route.fulfill({ json: { sessions: [session] } }),
  );
  await routeEvents(
    page,
    `**/api/cutroom/agents/sessions/${session.id}/events`,
    snapshotEvent(session),
  );
  let sent: (context: string) => void = () => {};
  const context = new Promise<string>((resolve) => {
    sent = resolve;
  });
  await page.route(
    `**/api/cutroom/agents/sessions/${session.id}/turns`,
    async (route) => {
      sent(route.request().postDataJSON().context);
      await route.fulfill({ status: 202, json: session });
    },
  );

  await page.goto(`/#project/${project.id}`);
  await page.locator('[data-clip="headline"]').click();
  await expect(page.locator('[data-clip="headline"]')).toHaveClass(/selected/);
  await page.getByLabel("Message your agent").fill("Make this bigger");
  await page.getByRole("button", { name: "Send message", exact: true }).click();

  const { editor } = JSON.parse(await context);
  expect(editor.compositionPath).toBe("index.html");
  expect(editor.selectedClips).toEqual([
    { id: "headline", name: "Headline", kind: "element", start: 1, end: 4 },
  ]);

  const published = async () =>
    (await (await request.get(`/api/projects/${project.id}/selection`)).json())
      .selection;
  await expect
    .poll(async () => (await published())?.target)
    .toEqual({ id: "headline", selector: "#headline" });
  expect(await published()).toMatchObject({
    compositionPath: "index.html",
    label: "Headline",
    textContent: "Hello",
  });
  await page.keyboard.press("Escape");
  await expect.poll(published).toBeNull();
});

for (const width of [80, 190]) {
  test(`a queued edit keeps all 550 selected clips with ${width}-character IDs`, async ({
    page,
    request,
  }) => {
    const project = ProjectSchema.parse(
      await (
        await request.post("/api/cutroom/projects", {
          data: { name: "Large selection" },
        })
      ).json(),
    );
    const ids = Array.from({ length: 550 }, (_, i) =>
      `part-${i}`.padEnd(width, "x"),
    );
    await writeFile(
      join(project.path, "index.html"),
      `<main data-composition-id="main" data-duration="609" data-fps="30" data-width="640" data-height="360">
      ${ids.map((id, i) => `<div id="${id}" class="clip" data-start="${i === 0 ? 0 : i + 59}" data-duration="${i === 0 ? 60 : 1}" data-track-index="0">Title ${i}</div>`).join("")}
      </main>`,
    );
    const turn = agentTurn(project.id);
    const session = turn.session([turn.ask, turn.plan], "running");
    await playSession(page, [session]);
    const path = `**/api/cutroom/agents/sessions/${session.id}/follow-ups`;
    await page.route(path, (route) =>
      route.fulfill({ status: 202, json: session }),
    );
    await page.goto(`/#project/${project.id}`);
    await page.locator(`[data-clip="${ids[0]}"]`).click();
    await page.keyboard.press("Control+a");
    await page
      .getByLabel("Message your agent")
      .fill("Change these titles together");
    const queued = page.waitForRequest(path);
    await page.getByRole("button", { name: "Queue follow-up" }).click();
    const { context } = agentTurnSchema.parse((await queued).postDataJSON());
    const { editor } = JSON.parse(context!);
    expect(editor.selectedClipCount).toBe(ids.length);
    if (width === 80) expect(editor.selectedElementIds).toEqual(ids);
    else {
      expect(editor.selectedElementIdsFile).toMatch(
        /^\.cutroom\/attachments\/selection-[a-f0-9]+\.json$/,
      );
      const saved = await readFile(
        join(project.path, editor.selectedElementIdsFile),
        "utf8",
      );
      expect(JSON.parse(saved)).toEqual(ids);
    }
  });
}

test("choosing a native skill sends the selected installation when names match", async ({
  page,
  request,
}, info) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Native skill selection" },
      })
    ).json(),
  );
  const name = "trim-audio";
  const globalPath = "/example/user/skills/trim-audio/SKILL.md";
  const projectPath = "/example/project/.agents/skills/trim-audio/SKILL.md";
  await page.route("**/api/cutroom/agents/capabilities?**", (route) =>
    route.fulfill({
      json: {
        provider: "codex",
        available: true,
        skills: [
          {
            name,
            description: "Trim an audio clip",
            enabled: true,
            path: globalPath,
          },
          {
            name,
            description: "Trim an audio clip",
            enabled: true,
            path: projectPath,
          },
          ...Array.from({ length: 8 }, (_, i) => ({
            name: `title-${i + 1}`,
            description: "Add a title to the selected clip",
            enabled: true,
          })),
        ],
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
    title: "Native skill selection",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: "idle",
    messages: [],
  };
  await page.route("**/api/cutroom/agents/sessions?**", (route) =>
    route.fulfill({ json: { sessions: [session] } }),
  );
  await routeEvents(
    page,
    `**/api/cutroom/agents/sessions/${session.id}/events`,
    snapshotEvent(session),
  );
  await page.route(
    `**/api/cutroom/agents/sessions/${session.id}/turns`,
    (route) => route.fulfill({ status: 202, json: session }),
  );

  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Agent", exact: true }).click();
  const message = page.getByLabel("Message your agent");
  const options = page
    .getByRole("listbox", { name: "Skills" })
    .getByRole("option");
  await page
    .getByRole("separator", { name: "Resize media panel" })
    .press("End");
  await message.fill("$");
  await expect(options.first()).toBeInViewport({ ratio: 1 });
  await message.press("ArrowUp");
  await expect(options.last()).toBeInViewport({ ratio: 1 });
  await message.press("Enter");
  await expect(message).toHaveValue("$title-8 ");
  await message.fill("$trim");
  await expect(options).toHaveCount(2);
  await expect(options.nth(0)).toContainText(globalPath);
  await expect(options.nth(1)).toContainText(projectPath);
  await page.getByRole("complementary", { name: "Agent" }).screenshot({
    path: info.outputPath("duplicate-skills.png"),
  });
  await message.fill("$tri the narration");
  await message.evaluate((input: HTMLTextAreaElement) =>
    input.setSelectionRange(4, 4),
  );
  await message.pressSequentially("m");
  await options.nth(1).click();
  await expect(message).toBeFocused();
  await expect(message).toHaveValue("$trim-audio  the narration");
  await message.pressSequentially("shorten");
  await page.reload();
  if (!(await message.isVisible()))
    await page.getByRole("button", { name: "Agent", exact: true }).click();
  await expect(message).toHaveValue("$trim-audio shorten the narration");
  const sent = page.waitForRequest(
    (outgoing) =>
      outgoing.method() === "POST" && outgoing.url().endsWith("/turns"),
  );
  await page.getByRole("button", { name: "Send message" }).click();
  expect((await sent).postDataJSON()).toMatchObject({
    text: "$trim-audio shorten the narration",
    skills: [{ name, path: projectPath }],
  });

  await expect(message).toHaveValue("");
  await message.fill("$trim-audio shorten the next clip");
  const typed = page.waitForRequest(
    (outgoing) =>
      outgoing.method() === "POST" && outgoing.url().endsWith("/turns"),
  );
  await page.getByRole("button", { name: "Send message" }).click();
  expect((await typed).postDataJSON()).toMatchObject({
    text: "$trim-audio shorten the next clip",
    skills: [{ name, path: globalPath }],
  });
});
