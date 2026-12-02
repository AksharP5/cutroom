import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { filmstripSettle, watchFilmstrip } from "./filmstrip-performance";
import { expect, test } from "./fixtures";

test("the rail borrows cached tiles, clamps the card, and names the chapter or agent pass", async ({
  page,
  request,
  baseURL,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Rail frames", width: 1920, height: 480, duration: 90 },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=640x160:rate=30:duration=8",
    "-threads",
    "1",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    join(project.path, "clip.mp4"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body>
    <main data-composition-id="main" data-width="1920" data-height="480" data-duration="90" data-fps="30">
      <video id="picture" src="clip.mp4" muted data-start="0" data-duration="8" data-track-index="0"></video>
      <div id="outro" class="clip" data-start="8" data-duration="82" data-track-index="1">Outro</div>
    </main></body></html>`,
  );
  const endpoint = `/api/cutroom/projects/${project.id}`;
  const read = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${endpoint}/timeline`)).json(),
    );
  const marks = await request.post(`${endpoint}/commands`, {
    data: {
      expectedRevision: (await read()).revision,
      commands: [
        { type: "setMarker", frame: 0, name: "Opening" },
        { type: "setMarker", frame: 240, name: "Outro" },
      ],
    },
  });
  expect(marks.ok(), await marks.text()).toBe(true);

  const client = new Client({ name: "rail-preview-test", version: "1" });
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
        label: "Name the closing card",
        commands: [{ type: "setClip", clipId: "outro", text: "End card" }],
      },
    });
    expect(edited.isError, JSON.stringify(edited.content)).not.toBe(true);
  } finally {
    await client.close();
  }

  await watchFilmstrip(page, false);
  await page.addInitScript(() => {
    if (self !== top) return;
    const probe = { decodes: 0 };
    Object.assign(window, { railPreviewProbe: probe });
    window.createImageBitmap = new Proxy(window.createImageBitmap, {
      apply(target, self, args) {
        probe.decodes++;
        return Reflect.apply(target, self, args);
      },
    });
  });
  const labels = page.waitForResponse(
    (response) =>
      response.url().includes("/timeline?") &&
      response.url().includes("clipEdits=1") &&
      response.ok(),
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  await labels;
  await filmstripSettle(page, (await read()).timeline.clips);

  const rail = page.locator(".programme-rail");
  const stage = page.locator(".edit-stage");
  const card = page.locator(".frame-preview-position");
  const canvas = card.locator("canvas");
  const clock = page.getByRole("button", { name: /^Current time/ });
  const parked = await clock.textContent();
  const [box, stageBox] = await Promise.all([
    rail.boundingBox(),
    stage.boundingBox(),
  ]);
  if (!box || !stageBox) throw new Error("Missing rail or stage");
  const y = box.y + box.height / 2;
  const requests: string[] = [];
  page.on("request", (request) => {
    if (
      /\/media\//.test(request.url()) ||
      request.url().includes("clipEdits=1")
    )
      requests.push(request.url());
  });
  const decodes = () =>
    page.evaluate(() => {
      const { railPreviewProbe } = window as Window & {
        railPreviewProbe?: { decodes: number };
      };
      if (!railPreviewProbe) throw new Error("Missing rail preview probe");
      return railPreviewProbe.decodes;
    });
  const before = await decodes();

  await expect(card).not.toHaveAttribute("data-visible", "");
  await page.mouse.move(box.x + 1, y);
  await expect(card).toHaveAttribute("data-visible", "");
  await expect(canvas).toBeVisible();
  await expect(canvas).toHaveCSS("width", "176px");
  await expect(canvas).toHaveCSS("height", "99px");
  await expect(card.locator(".frame-preview-label")).toHaveText("Opening");
  await expect(card.locator(".frame-preview-time")).toHaveText(
    /^00:00:00:0[0-3]$/,
  );
  expect((await card.boundingBox())?.x).toBeCloseTo(stageBox.x + 12, 0);

  await page.mouse.move(box.x + box.width - 1, y);
  await expect(card.locator(".frame-preview-label")).toHaveText(
    "Name the closing card",
  );
  await expect(card.locator(".frame-preview-label")).toHaveAttribute(
    "data-agent",
    "",
  );
  await expect(canvas).toBeHidden();
  const last = await card.boundingBox();
  expect(last && last.x + last.width).toBeCloseTo(
    stageBox.x + stageBox.width - 12,
    0,
  );
  await expect(clock).toHaveText(parked ?? "");
  expect(requests).toEqual([]);
  expect(await decodes()).toBe(before);

  await page.mouse.down();
  await expect(card).not.toHaveAttribute("data-visible", "");
  await expect(card.locator(".frame-preview-card")).toHaveCSS("opacity", "0");
  await page.mouse.up();
  await expect(clock).not.toHaveText(parked ?? "");
});
