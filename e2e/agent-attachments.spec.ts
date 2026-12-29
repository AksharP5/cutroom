import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { agentTurnSchema } from "../src/shared/agent";
import { AnnotationSchema, ProjectSchema } from "../src/shared/project";
import { agentTurn, playSession } from "./agent-turn";
import { expect, test } from "./fixtures";

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2V8AAAAASUVORK5CYII=";

test("inspect and remove a draft image without losing the message", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Check an attachment" },
      })
    ).json(),
  );
  await writeFile(join(project.path, "shot.png"), Buffer.from(png, "base64"));
  await page.goto(`/#project/${project.id}`);
  const draft = page.getByRole("textbox", { name: "Message your agent" });
  await page
    .getByRole("separator", { name: "Resize media panel" })
    .press("End");
  const text = "Use this frame for the title.\n".repeat(10);
  await draft.fill(text);
  await page.getByRole("button", { name: "Attach a file" }).click();
  await page.getByRole("button", { name: /^shot\.png / }).click();
  await page.getByRole("button", { name: "Attach file", exact: true }).click();
  const preview = page.getByRole("button", { name: "Preview shot.png" });
  await expect(preview).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Send message" }),
  ).toBeInViewport({ ratio: 1 });
  await preview.click();
  await expect(
    page
      .getByRole("dialog", { name: "shot.png" })
      .getByRole("img", { name: "shot.png" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(preview).toBeFocused();
  await page.getByRole("button", { name: "Remove shot.png" }).click();
  await expect(preview).toHaveCount(0);
  await expect(draft).toBeFocused();
  await expect(draft).toHaveValue(text);
});

test("a slow attachment stays in the picker and Cancel keeps it out of the next draft", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Cancel an attachment" },
      })
    ).json(),
  );
  await writeFile(join(project.path, "first.txt"), "First");
  await writeFile(join(project.path, "second.txt"), "Second");
  const pending = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const path = `/api/cutroom/projects/${project.id}/attachments/import`;
  await page.route(
    path,
    async (route) => {
      pending.resolve();
      await release.promise;
      await route.continue();
    },
    { times: 1 },
  );
  await page.goto(`/#project/${project.id}`);
  const dialog = page.getByRole("dialog", { name: "Attach a file" });
  const picker = page.getByRole("button", { name: "Attach a file" });
  const attach = dialog.getByRole("button", {
    name: "Attach file",
    exact: true,
  });
  try {
    await picker.click();
    await dialog.getByRole("button", { name: /^first\.txt / }).click();
    await attach.click();
    await pending.promise;
    await expect(dialog.getByRole("status")).toHaveText("Attaching…");
    await expect(attach).toBeDisabled();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await picker.click();
    await dialog.getByRole("button", { name: /^second\.txt / }).click();
    const response = page.waitForResponse(path);
    release.resolve();
    await (await response).finished();

    await page.route(
      path,
      (route) =>
        route.fulfill({ status: 409, json: { error: "File is busy." } }),
      { times: 1 },
    );
    await attach.click();
    await expect(dialog.getByRole("alert")).toContainText("File is busy.");
    await expect(attach).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("button", { name: "Remove second.txt" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Remove first.txt" }),
    ).toHaveCount(0);
  } finally {
    release.resolve();
  }
});

test("a follow-up accepted after reopening its project does not return as a draft", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Queued edit" },
      })
    ).json(),
  );
  await writeFile(join(project.path, "shot.png"), Buffer.from(png, "base64"));
  const turn = agentTurn(project.id);
  const running = turn.session([turn.ask, turn.plan], "running");
  await playSession(page, [running]);
  const path = `**/api/cutroom/agents/sessions/${running.id}/follow-ups`;
  const accepted = Promise.withResolvers<void>();
  await page.route(path, async (route) => {
    await accepted.promise;
    await route.fulfill({ status: 202, json: { id: running.id } });
  });

  await page.goto(`/#project/${project.id}`);
  const draft = page.getByLabel("Message your agent");
  const text = "Hold on this frame.";
  await draft.fill(text);
  await page.getByRole("button", { name: "Attach a file" }).click();
  await page.getByRole("button", { name: /^shot\.png / }).click();
  await page.getByRole("button", { name: "Attach file", exact: true }).click();
  const queued = page.waitForRequest(path);
  await page.getByRole("button", { name: "Queue follow-up" }).click();
  await queued;
  await page.getByRole("button", { name: "Projects", exact: true }).click();
  await page.locator(`.home-project[data-project="${project.id}"]`).click();
  await expect(draft).toHaveValue(text);
  const preview = page.getByRole("button", { name: "Preview shot.png" });
  await expect(preview).toBeVisible();
  accepted.resolve();
  await expect(draft).toHaveValue("");
  await expect(preview).toHaveCount(0);
  await page.reload();
  await expect(draft).toHaveValue("");
  await expect(preview).toHaveCount(0);
});

test("an idle window cannot overwrite a newer agent draft and its attachment", async ({
  page,
  request,
  context,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Shared draft" },
      })
    ).json(),
  );
  await writeFile(join(project.path, "shot.png"), Buffer.from(png, "base64"));
  await page.goto(`/#project/${project.id}`);
  const draft = page.getByLabel("Message your agent");
  await expect(draft).toHaveValue("");
  const second = await context.newPage();
  try {
    await second.goto(page.url());
    const text = "Hold on this frame for the title.";
    await second.getByLabel("Message your agent").fill(text);
    await second.getByRole("button", { name: "Attach a file" }).click();
    await second.getByRole("button", { name: /^shot\.png / }).click();
    await second
      .getByRole("button", { name: "Attach file", exact: true })
      .click();
    await expect(
      second.getByRole("button", { name: "Preview shot.png" }),
    ).toBeVisible();
    await second.goto("about:blank");
    await page.reload();
    await expect(draft).toHaveValue(text);
    await expect(
      page.getByRole("button", { name: "Preview shot.png" }),
    ).toBeVisible();
  } finally {
    await second.close();
  }
});

test("a sent review frame appears in chat and opens at full size", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Review frame in conversation" },
      })
    ).json(),
  );
  const base = `/api/cutroom/projects/${project.id}`;
  const saved = await request.post(`${base}/attachments`, {
    data: {
      image: `data:image/png;base64,${png}`,
    },
  });
  expect(saved.ok()).toBe(true);
  const { path } = z.object({ path: z.string() }).parse(await saved.json());
  const { id } = AnnotationSchema.parse(
    await (
      await request.post(`${base}/annotations`, {
        data: {
          kind: "comment",
          time: 1,
          body: "Lift title",
          compositionPath: "index.html",
        },
      })
    ).json(),
  );
  expect(
    (
      await request.put(`${base}/review/${id}/frame`, {
        data: { framePath: path },
      })
    ).ok(),
  ).toBe(true);

  const { ask, session } = agentTurn(project.id);
  const chat = session([], "idle");
  const missingFrame = { path: join(project.path, "missing-frame.png") };
  const textFile = { path: join(project.path, "index.html") };
  const sentChat = session(
    [{ ...ask, attachments: [missingFrame, textFile] }],
    "idle",
  );
  const timeline = await playSession(page, [chat, sentChat]);
  await page.route(`**/agents/sessions/${chat.id}/turns`, async (route) => {
    const sent = agentTurnSchema.parse(route.request().postDataJSON());
    sentChat.messages = [
      {
        ...ask,
        text: sent.text,
        attachments: [...sent.attachments, { path }, missingFrame, textFile],
      },
    ];
    await route.fulfill({ status: 202, json: sentChat });
    await timeline.advance();
  });

  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Send now" }).click();
  const message = page.locator(".message-user");
  await expect(message).toContainText("Work through my review notes.");
  const filename = path.split("/").at(-1) ?? path;
  const opener = message.getByRole("button", { name: filename });
  const thumbnail = opener.getByRole("img");
  await expect(thumbnail).toHaveAttribute("loading", "lazy");
  await expect
    .poll(() => thumbnail.evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBe(1);
  await expect(
    message.getByText("missing-frame.png", { exact: true }),
  ).toBeVisible();
  await expect(message.getByText("index.html", { exact: true })).toBeVisible();
  await opener.click();
  const dialog = page.getByRole("dialog", { name: filename });
  await expect(dialog.getByRole("img", { name: filename })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
});
