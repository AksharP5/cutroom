import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { ReviewItemSchema } from "../src/shared/review";
import { createPositionProject, positionField } from "./position-helpers";
import { readTimeline } from "./timeline-picks";

const open = async (page: Page, request: APIRequestContext) => {
  const project = await createPositionProject(
    request,
    { name: "Close while typing", width: 640, height: 360, duration: 2 },
    `<!doctype html><html><head><style>html,body{margin:0;background:#000}#title{position:absolute;left:60px;top:100px;color:#fff;font:24px sans-serif}</style></head><body><main id="main" data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="2"><div id="title" class="clip" data-start="0" data-duration="2" data-track-index="0">Launch day</div></main></body></html>`,
  );
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i", "color=red:s=64x64:d=1"],
    join(project.path, "red.mp4"),
  ]);
  await page.goto(`/#project/${project.id}`);
  await page.locator('[data-clip="title"]').click();
  return project;
};

for (const { name, typed, shown = typed } of [
  { name: "Text", typed: "New words" },
  { name: "Position X", typed: "42", shown: "42 px" },
  { name: "Name V1", typed: "Titles" },
])
  test(`closing the page while typing in ${name} warns and keeps what was typed`, async ({
    page,
    request,
  }) => {
    const project = await open(page, request);
    const field =
      name === "Name V1"
        ? page.getByRole("textbox", { name })
        : positionField(page, name);
    await field.fill(typed);
    const warning = page.waitForEvent("dialog");
    await page.close({ runBeforeUnload: true });
    const dialog = await warning;
    expect(dialog.type()).toBe("beforeunload");
    await dialog.dismiss();
    await expect(field).toHaveValue(shown);
    await expect
      .poll(async () => {
        const { clips, tracks } = await readTimeline(request, project.id);
        const [clip] = clips;
        return {
          Text: clip?.text,
          "Position X": clip?.x,
          "Name V1": tracks[0]?.name,
        }[name];
      })
      .toBe(name === "Position X" ? 42 : typed);
  });

test("closing the page while writing a note warns and keeps the note open", async ({
  page,
  request,
}) => {
  await open(page, request);
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  const picture = (await page.locator(".edit-picture").boundingBox())!;
  await page.mouse.click(picture.x + 200, picture.y + 200);
  const note = page.getByLabel("What should change?");
  await note.fill("Make the title");
  const warning = page.waitForEvent("dialog");
  await page.close({ runBeforeUnload: true });
  await (await warning).dismiss();
  await expect(note).toHaveValue("Make the title");
});

test("closing the page while answering an agent warns and keeps the answer", async ({
  page,
  request,
}) => {
  await page.addInitScript(() => {
    const held: string[] = [];
    Object.assign(window, {
      held,
      cutroomDesktop: { closeHeld: async (why: string) => void held.push(why) },
    });
  });
  const project = await open(page, request);
  const review = `/api/cutroom/projects/${project.id}/review`;
  const { id } = ReviewItemSchema.parse(
    await (
      await request.post(review, { data: { body: "Swap the logo", time: 1 } })
    ).json(),
  );
  await request.post(`${review}/${id}/agent`, {
    data: { type: "block", question: "Which logo file should I use?" },
  });
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await page.getByRole("button", { name: "Answer", exact: true }).click();
  const answer = page.getByLabel("Answer the agent");
  await answer.fill("Use the white");
  const warning = page.waitForEvent("dialog");
  await page.close({ runBeforeUnload: true });
  await (await warning).dismiss();
  await expect(answer).toHaveValue("Use the white");
  expect(await page.evaluate(() => Reflect.get(window, "held"))).toEqual([
    "Send or cancel your answer to the agent before closing Cutroom.",
  ]);

  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  const closed = page.waitForEvent("close");
  await page.close({ runBeforeUnload: true });
  await closed;
});

test("closing the page while typing a file name leaves the file alone", async ({
  page,
  request,
}) => {
  const project = await open(page, request);
  await page.getByText("red.mp4").first().click({ button: "right" });
  await page.getByRole("menuitem", { name: /Rename/ }).click();
  await page.getByRole("textbox", { name: /^Rename/ }).fill("Hal");
  const renames: string[] = [];
  page.on("request", (sent) => {
    if (sent.method() !== "GET") renames.push(sent.url());
  });
  const closed = page.waitForEvent("close");
  await page.close({ runBeforeUnload: true });
  await closed;
  expect(renames).toEqual([]);
  expect(await readdir(project.path)).toContain("red.mp4");
});
