import { execFile } from "node:child_process";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { CDPSession, Locator, Page } from "@playwright/test";
import { z } from "zod";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";

const SRT = "1\n00:00:00,500 --> 00:00:02,000\nMake room for this\n";

let project: z.infer<typeof ProjectSchema>;
let input: CDPSession;

test.beforeEach(async ({ page, request }) => {
  project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Composing keys", duration: 3 },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i", "color=blue:s=320x180:r=30:d=3"],
    ...["-f", "lavfi", "-i", "sine=d=3", "-pix_fmt", "yuv420p"],
    join(project.path, "talk.mp4"),
  ]);
  const index = join(project.path, "index.html");
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      /(<main[^>]*>)[\s\S]*<\/main>/,
      `$1<video id="talk" class="clip" src="talk.mp4" data-start="0" data-duration="3" data-track-index="0" data-has-audio="true"></video></main>`,
    ),
  );
  input = await page.context().newCDPSession(page);
});

async function open(page: Page) {
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="talk"]')).toBeVisible();
}

/** Empties the field and leaves the input method with a word it has not finished. */
async function compose(field: Locator) {
  await field.fill("");
  await input.send("Input.imeSetComposition", {
    text: "おおきく",
    selectionStart: 4,
    selectionEnd: 4,
  });
  await expect(field).toHaveValue("おおきく");
}

test("Enter while composing the export's file name does not start the export", async ({
  page,
  request,
}) => {
  await open(page);
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  const field = dialog.getByLabel("File name", { exact: true });
  await compose(field);
  await page.keyboard.press("Enter");
  await expect(field).toHaveValue("おおきく");
  await input.send("Input.insertText", { text: "大きく" });
  await expect(field).toHaveValue("大きく");
  expect(
    await (await request.get(`/api/projects/${project.id}/exports`)).json(),
  ).toEqual({ renders: [] });
});

test("Esc while composing a caption keeps the edit", async ({
  page,
  request,
}) => {
  const path = `/api/cutroom/projects/${project.id}`;
  const { id: transcriptId } = z.object({ id: z.string() }).parse(
    await (
      await request.post(`${path}/transcripts/subtitles`, {
        data: {
          mediaPath: "talk.mp4",
          elementId: "talk",
          format: "srt",
          text: SRT,
        },
      })
    ).json(),
  );
  const generated = await request.post(`${path}/captions`, {
    data: { action: "generate", transcriptId, style: "highlight" },
  });
  expect(generated.ok(), await generated.text()).toBe(true);
  await open(page);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  await page
    .locator(".transcript-words button", { hasText: /^room/ })
    .click({ modifiers: ["Shift"] });
  await page.getByRole("button", { name: "Caption", exact: true }).click();
  await page.getByRole("menuitem", { name: "Edit caption" }).click();
  const field = page.getByRole("textbox", { name: "Caption text" });
  await compose(field);
  await page.keyboard.press("Escape");
  await expect(field).toHaveValue("おおきく");
  await input.send("Input.insertText", { text: "大きく" });
  await expect(field).toHaveValue("大きく");
  await page.keyboard.press("Escape");
  await expect(field).toHaveCount(0);
});

test("Enter and Esc while composing a media file's name leave the rename open", async ({
  page,
}) => {
  await open(page);
  const media = page.getByRole("region", { name: "Media", exact: true });
  await media
    .getByRole("listitem")
    .filter({ hasText: "talk.mp4" })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
  const field = media.getByRole("textbox", { name: "Rename talk.mp4" });
  await compose(field);
  for (const key of ["Enter", "Escape"]) {
    await page.keyboard.press(key);
    await expect(field).toHaveValue("おおきく");
    await expect(field).toBeFocused();
  }
  await input.send("Input.insertText", { text: "大きく" });
  await expect(field).toHaveValue("大きく");
  await page.keyboard.press("Enter");
  await expect(
    media.getByRole("listitem").filter({ hasText: "大きく.mp4" }),
  ).toBeVisible();
  expect((await stat(join(project.path, "大きく.mp4"))).isFile()).toBe(true);
});
