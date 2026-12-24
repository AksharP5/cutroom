import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";

const TAKE = "https://media.invalid/interview-take.mp4";

test("a project with a video from the web says so on opening, keeps drawing the rest, and names why a download failed", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Web take", duration: 6 },
      })
    ).json(),
  );
  const index = join(project.path, "index.html");
  const html = await readFile(index, "utf8");
  await writeFile(
    index,
    html.replace(
      /(<[^>]*data-composition-id=[^>]*>)/,
      `$1<video id="take" class="clip" data-start="0" data-duration="5" data-track-index="9" muted playsinline src="${TAKE}" style="position:absolute;left:0;top:0;width:200px;height:200px"></video>`,
    ),
  );
  const asked: string[] = [];
  page.on("response", (response) => {
    if (response.url().startsWith("https://")) asked.push(response.url());
  });

  await page.goto(`/#project/${project.id}`);
  const offer = page.getByRole("region", { name: "Files from the web" });
  await expect(offer).toContainText(
    "1 file from the web is missing from the preview",
  );
  await expect(offer).toContainText("media.invalid");
  const preview = page.frameLocator(".edit-frame[data-live]");
  await expect(preview.locator("video[data-cutroom-offline]")).toHaveCount(1);
  await expect(preview.getByText("Web take", { exact: true })).toBeVisible();
  await expect(page.locator(".edit-picture")).not.toHaveAttribute("data-empty");

  await offer.getByRole("button", { name: "Download" }).click();
  await expect(offer).toContainText(
    "1 file from the web couldn't be downloaded",
  );
  await expect(offer).toContainText("Cutroom couldn't reach the site.");
  await offer.getByRole("button", { name: "Details" }).click();
  await expect(offer.getByRole("listitem")).toContainText(TAKE);
  expect(await readFile(index, "utf8")).toContain(TAKE);
  expect(asked).toEqual([]);

  await offer.getByRole("button", { name: "Hide" }).click();
  await expect(offer).toHaveCount(0);
});
