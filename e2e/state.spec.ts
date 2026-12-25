import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "./fixtures";
import type { Page } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import type { AgentSession } from "../src/shared/agent";

async function agentConfiguration(page: Page) {
  await page.route("**/api/cutroom/agents/capabilities?**", (route) =>
    route.fulfill({
      json: {
        provider: "codex",
        available: true,
        skills: [],
        models: [],
        mcpServers: [],
      },
    }),
  );
}

test("changing projects closes a saved review frame and clears project-local review state", async ({
  page,
  request,
}) => {
  await agentConfiguration(page);
  const first = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Review project one" },
      })
    ).json(),
  );
  const second = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Review project two" },
      })
    ).json(),
  );
  const capture = await request.post(
    `/api/cutroom/projects/${first.id}/attachments`,
    {
      data: {
        image:
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2V8AAAAASUVORK5CYII=",
      },
    },
  );
  const frame = (await capture.json()) as { path: string };
  expect(
    (
      await request.post(`/api/cutroom/projects/${first.id}/annotations`, {
        data: {
          kind: "comment",
          body: "Only in project one",
          time: 0,
          framePath: frame.path,
        },
      })
    ).ok(),
  ).toBeTruthy();
  await page.goto(`/#project/${first.id}`);
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await page.getByRole("button", { name: "View annotated frame" }).click();
  await expect(
    page.getByRole("dialog", { name: "Review at 00:00:00:00" }),
  ).toBeVisible();
  await page.evaluate((id) => {
    location.hash = `project/${id}`;
  }, second.id);
  await expect(
    page.getByRole("button", { name: "Review project two", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(
    page.getByText("Only in project one", { exact: true }),
  ).toHaveCount(0);
});

test("switching chats during a submission keeps the next draft", async ({
  page,
  request,
}) => {
  await agentConfiguration(page);
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Chat admission" },
      })
    ).json(),
  );
  const session: AgentSession = {
    id: crypto.randomUUID(),
    projectId: project.id,
    provider: "codex",
    title: "A request",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: "idle",
    messages: [],
  };
  await page.route("**/api/cutroom/agents/sessions?**", (route) =>
    route.fulfill({ json: { sessions: [] } }),
  );
  await page.route("**/api/cutroom/agents/sessions", (route) =>
    route.fulfill({ status: 201, json: session }),
  );
  await page.route(
    `**/api/cutroom/agents/sessions/${session.id}/events`,
    (route) =>
      route.fulfill({
        contentType: "text/event-stream",
        body: `data: ${JSON.stringify({ seq: 0, event: { type: "snapshot", session } })}\n\n`,
      }),
  );
  let release = () => {};
  const accepted = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered = () => {};
  const pending = new Promise<void>((resolve) => {
    entered = resolve;
  });
  await page.route(
    `**/api/cutroom/agents/sessions/${session.id}/turns`,
    async (route) => {
      entered();
      await accepted;
      await route.fulfill({ status: 202, json: session });
    },
  );
  try {
    await page.goto(`/#project/${project.id}`);
    const composer = page.getByLabel("Message your agent");
    await composer.fill("First request");
    await page
      .getByRole("button", { name: "Send message", exact: true })
      .click();
    await pending;
    await expect(page.getByRole("button", { name: /^Model:/ })).toBeDisabled();
    await page.getByRole("button", { name: "New chat", exact: true }).click();
    await expect(composer).toBeFocused();
    await composer.fill("The next request");
    const refreshed = page.waitForRequest("**/api/cutroom/agents/sessions?**");
    release();
    await refreshed;
    await expect(
      page.getByRole("button", { name: "Chats, New chat" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Send message", exact: true }),
    ).toBeEnabled();
    await expect(composer).toHaveValue("The next request");
  } finally {
    release();
  }
});

test("a transcription job survives leaving its project and retries a temporary polling failure", async ({
  page,
  request,
}) => {
  await agentConfiguration(page);
  const first = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Transcription one" },
      })
    ).json(),
  );
  const second = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Transcription two" },
      })
    ).json(),
  );
  await page.route(`**/api/cutroom/projects/${first.id}/media`, (route) =>
    route.fulfill({
      json: {
        media: [
          {
            mediaPath: "speech.wav",
            sourceFile: "index.html",
            label: "Speech",
            kind: "audio",
            uses: 1,
          },
        ],
      },
    }),
  );
  const job = {
    id: crypto.randomUUID(),
    projectId: first.id,
    status: "running",
    message: "Transcribing project one",
    progress: 0.1,
  };
  await page.route(`**/api/cutroom/projects/${first.id}/transcribe`, (route) =>
    route.fulfill({ status: 202, json: job }),
  );
  let polls = 0;
  let failNext = false;
  let finish = false;
  await page.route(`**/api/cutroom/transcription-jobs/${job.id}`, (route) => {
    if (route.request().method() === "DELETE")
      return route.fulfill({ json: { ...job, status: "cancelled" } });
    polls++;
    if (failNext) {
      failNext = false;
      finish = true;
      return route.fulfill({
        status: 503,
        json: { error: "Temporary interruption" },
      });
    }
    return route.fulfill({
      json: finish ? { ...job, status: "cancelled" } : job,
    });
  });
  await page.goto(`/#project/${first.id}`);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  await page
    .getByRole("button", { name: "Transcribe locally", exact: true })
    .click();
  await expect(
    page.getByText("Transcribing project one", { exact: true }),
  ).toBeVisible();
  await page.evaluate((id) => {
    location.hash = `project/${id}`;
  }, second.id);
  await expect(
    page.getByRole("button", { name: second.name, exact: true }),
  ).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#project/${second.id}(?:\\?|$)`));
  await expect(
    page.getByText("Transcribing project one", { exact: true }),
  ).toHaveCount(0);
  await page.evaluate((id) => {
    location.hash = `project/${id}`;
  }, first.id);
  await expect(
    page.getByRole("button", { name: first.name, exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Transcribing project one", { exact: true }),
  ).toBeVisible();
  failNext = true;
  const before = polls;
  await expect(
    page.getByRole("button", { name: "Transcribe locally", exact: true }),
  ).toBeEnabled({ timeout: 10000 });
  expect(polls).toBeGreaterThan(before + 1);
  await page.goBack();
  await expect(
    page.getByRole("button", { name: second.name, exact: true }),
  ).toBeVisible();
  await page.goForward();
  await expect(
    page.getByRole("button", { name: first.name, exact: true }),
  ).toBeVisible();
});

test("importing a transcript never reads as transcribing, and a Script read error goes once a read succeeds", async ({
  page,
  request,
}) => {
  await agentConfiguration(page);
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Script reads" },
      })
    ).json(),
  );
  execFileSync("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i", "sine=duration=2"],
    join(project.path, "speech.wav"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    '<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="180" data-fps="30" data-duration="2"><audio id="speech" class="clip" src="speech.wav" data-start="0" data-duration="2" data-track-index="0"></audio></main></body></html>',
  );
  const base = `**/api/cutroom/projects/${project.id}`;
  let importNow = () => {};
  const held = new Promise<void>((resolve) => (importNow = resolve));
  await page.route(`${base}/transcripts/import`, async (route) => {
    await held;
    await route.continue();
  });
  let failing = false;
  await page.route(`${base}/transcripts`, (route) =>
    failing
      ? route.fulfill({ status: 503, json: { error: "Not ready yet" } })
      : route.fallback(),
  );
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  const panel = page.getByRole("region", { name: "Script editor" });
  const transcribe = panel.getByRole("button", { name: /^Transcrib/ });
  await expect(transcribe).toBeEnabled();
  await panel.locator('input[type="file"]').setInputFiles({
    name: "words.json",
    mimeType: "application/json",
    buffer: Buffer.from('[{"id":"hello","text":"Hello","start":0,"end":1}]'),
  });
  await expect(transcribe).toBeDisabled();
  await expect(transcribe).toHaveText("Transcribe locally");
  importNow();
  await expect(panel.getByRole("button", { name: "Hello" })).toBeVisible();

  const refresh = panel.getByRole("button", { name: "Refresh media clips" });
  failing = true;
  await refresh.click();
  await expect(panel.getByRole("alert")).toContainText("Not ready yet");
  failing = false;
  await refresh.click();
  await expect(panel.getByRole("alert")).toHaveCount(0);
});

test("streamed deltas remain ordered through the final idle event", async ({
  page,
  request,
}) => {
  await agentConfiguration(page);
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Streaming order" },
      })
    ).json(),
  );
  const messageId = crypto.randomUUID();
  const session: AgentSession = {
    id: crypto.randomUUID(),
    projectId: project.id,
    provider: "codex",
    title: "Streamed response",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: "running",
    messages: [
      {
        id: messageId,
        role: "assistant",
        text: "",
        status: "streaming",
        createdAt: new Date().toISOString(),
      },
    ],
  };
  await page.route("**/api/cutroom/agents/sessions?**", (route) =>
    route.fulfill({ json: { sessions: [session] } }),
  );
  const deltas = Array.from({ length: 40 }, (_, index) => `word${index} `);
  const events = [
    { type: "snapshot", session },
    ...deltas.map((text) => ({ type: "delta", messageId, text })),
    { type: "status", status: "idle" },
  ];
  await page.route(
    `**/api/cutroom/agents/sessions/${session.id}/events`,
    (route) =>
      route.fulfill({
        contentType: "text/event-stream",
        body: events
          .map((event, seq) => `data: ${JSON.stringify({ seq, event })}\n\n`)
          .join(""),
      }),
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".message-assistant .markdown")).toHaveText(
    deltas.join("").trim(),
  );
  await expect(page.getByRole("button", { name: /^Model:/ })).toBeEnabled();
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await expect(page.locator(".message-assistant")).toHaveCount(0);
});
