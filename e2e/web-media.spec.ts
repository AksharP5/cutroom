import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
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
  await expect(
    page.locator('[data-clip-label="take"]').getByText("Not downloaded"),
  ).toBeVisible();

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

test("timeline_view names each web file a frame leaves out, and Save Frame refuses the frame", async ({
  request,
  baseURL,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Web files", duration: 6 },
      })
    ).json(),
  );
  const index = join(project.path, "index.html");
  const picture = "https://media.invalid/chart.png";
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      /(<[^>]*data-composition-id=[^>]*>)/,
      `$1<video id="take" class="clip" data-start="0" data-duration="5" data-track-index="9" muted playsinline src="${TAKE}"></video><img id="chart" class="clip" data-start="0" data-duration="5" data-track-index="10" src="${picture}">`,
    ),
  );
  const client = new Client({ name: "Web files", version: "1" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
        requestInit: { headers: { origin: baseURL! } },
      }),
    );
    const reply = await client.callTool({
      name: "timeline_view",
      arguments: { projectId: project.id, frame: 30, width: 320 },
    });
    expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
    const text = z
      .array(z.object({ text: z.string().default("image") }))
      .parse(reply.content)
      .map((part) => part.text)
      .join("\n");
    for (const url of [TAKE, picture])
      expect(text).toMatch(
        new RegExp(
          `Not downloaded on V\\d: ${RegExp.escape(url)} is on the web`,
        ),
      );
  } finally {
    await client.close();
  }
  const still = await request.post(`/api/projects/${project.id}/still`, {
    data: { frame: 30 },
  });
  expect(still.status()).toBe(422);
  expect(await still.text()).toContain(
    `Download these web files before saving this frame: ${picture}, ${TAKE}.`,
  );
});
