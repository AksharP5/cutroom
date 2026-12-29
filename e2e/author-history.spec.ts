import type { APIRequestContext } from "@playwright/test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { REVIEW_LEDGER_PATH } from "../src/shared/review";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { clipVersions } from "../src/server/projects/changes";
import { onServerEvent } from "./event-stream";
import { seekFrame } from "./position-helpers";
import { expect, openAgentEdits, test } from "./fixtures";
import { readRow } from "./menus";

test("author undo and redo preserve migrated review marks, acceptance, and unrelated files", async ({
  page,
  request,
  baseURL,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Author history", width: 640, height: 360, duration: 10 },
      })
    ).json(),
  );
  const api = `/api/cutroom/projects/${project.id}`;
  const read = async (detail = false) =>
    TimelineViewSchema.parse(
      await (
        await request.get(`${api}/timeline${detail ? "?clipEdits=1" : ""}`)
      ).json(),
    );
  const client = new Client({ name: "Codex", version: "1" });
  const otherClient = new Client({ name: "Codex", version: "1" });
  const connect = (client: Client) =>
    client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
        requestInit: { headers: { origin: baseURL! } },
      }),
    );
  await connect(client);
  await connect(otherClient);
  try {
    await page.goto(`/#project/${project.id}`);
    await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
    const picture = page.frameLocator("iframe[data-live]").locator("#headline");
    await expect(picture).toHaveText("Author history");
    await seekFrame(page, 60);
    await page.keyboard.press("m");
    const marker = page.getByRole("button", { name: "Marker Marker 1" });
    await expect(marker).toBeVisible();
    await expect
      .poll(async () => (await read()).timeline.markers.length)
      .toBe(1);
    const markerBefore = (await read()).timeline.markers;
    const beforeSignature = (await clipVersions(project, "index.html")).get(
      "headline",
    );

    const edited = await client.callTool({
      name: "timeline_edit",
      arguments: {
        projectId: project.id,
        expectedRevision: (await read()).revision,
        commands: [
          { type: "setClip", clipId: "headline", text: "Codex opening" },
        ],
      },
    });
    expect(edited.isError, JSON.stringify(edited.content)).not.toBe(true);
    const { historyId } = z
      .object({ historyId: z.string() })
      .parse(edited.structuredContent);
    await expect(picture).toHaveText("Codex opening");
    const mark = page.locator('[data-agent-span~="headline"]');
    await expect(mark).toHaveCount(0);
    const edit = (await read(true)).clipEdits?.find(
      (row) => row.clipId === "headline",
    );
    expect(edit).toMatchObject({ historyId, accepted: false });
    const signature = (await clipVersions(project, "index.html")).get(
      "headline",
    );
    const legacy = JSON.stringify({
      schemaVersion: 1,
      items: [],
      clipEdits: [{ ...edit, signature, beforeSignature }],
    });
    const ledger = join(project.path, ".cutroom/review.json");
    await rm(join(project.path, REVIEW_LEDGER_PATH));
    await writeFile(ledger, legacy);
    await page.reload();
    await expect(picture).toHaveText("Codex opening");
    await openAgentEdits(page);
    await expect(mark).toBeVisible();
    expect(JSON.parse(await readFile(ledger, "utf8"))).toMatchObject({
      schemaVersion: 1,
      clipEdits: [],
    });
    expect(
      await readFile(join(project.path, ".cutroom/review.v1.json"), "utf8"),
    ).toBe(legacy);
    expect((await read(true)).clipEdits).toContainEqual(edit);

    const media = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ioAAAAASUVORK5CYII=",
      "base64",
    );
    const uploaded = await request.post(
      `/api/projects/${project.id}/upload?dir=assets`,
      {
        multipart: {
          file: { name: "imported.png", mimeType: "image/png", buffer: media },
        },
      },
    );
    expect(uploaded.ok(), await uploaded.text()).toBe(true);
    await writeFile(join(project.path, "assets/outside.png"), media);
    await expect(page.getByText("imported.png", { exact: true })).toBeVisible();
    await expect(page.getByText("outside.png", { exact: true })).toBeVisible();
    const entries = async () =>
      (await (await request.get(`${api}/history`)).json()).entries;
    expect(await entries()).toContainEqual(
      expect.objectContaining({
        label: "Imported 1 file",
        author: { kind: "person", name: "You" },
        step: false,
        files: expect.arrayContaining([
          expect.objectContaining({ path: "assets/imported.png" }),
        ]),
      }),
    );
    const html = await readFile(join(project.path, "index.html"), "utf8");
    const beforeUndo = await picture.screenshot();

    await page.keyboard.press("Control+z");
    await expect(marker).toHaveCount(0);
    await expect.poll(async () => (await read()).timeline.markers).toEqual([]);
    await expect(picture).toHaveText("Codex opening");
    await expect(mark).toBeVisible();
    expect(await picture.screenshot()).toEqual(beforeUndo);
    expect(await readFile(join(project.path, "index.html"), "utf8")).toBe(html);
    expect(await readFile(join(project.path, "assets/imported.png"))).toEqual(
      media,
    );
    expect(await readFile(join(project.path, "assets/outside.png"))).toEqual(
      media,
    );
    // The undo recorded the outside file as its own entry, and left it alone.
    expect(await entries()).toContainEqual(
      expect.objectContaining({
        label: "Added 1 file",
        author: { kind: "outside", name: "Outside" },
        step: false,
        files: expect.arrayContaining([
          expect.objectContaining({ path: "assets/outside.png" }),
        ]),
      }),
    );

    await page.keyboard.press("Control+z");
    await expect(page.getByText("Nothing of yours to undo")).toBeVisible();
    await expect(page.getByText("imported.png", { exact: true })).toBeVisible();
    await expect(page.getByText("outside.png", { exact: true })).toBeVisible();

    await page.keyboard.press("Control+Shift+z");
    await expect(marker).toBeVisible();
    await expect
      .poll(async () => (await read()).timeline.markers)
      .toEqual(markerBefore);
    await expect(picture).toHaveText("Codex opening");
    await expect(mark).toBeVisible();

    const history = (client: Client, name: string) =>
      client.callTool({ name, arguments: { projectId: project.id } });
    const stranger = await history(otherClient, "history_undo");
    expect(stranger.structuredContent).toMatchObject({
      result: { entry: null },
    });
    expect(
      (await history(client, "history_undo")).structuredContent,
    ).toMatchObject({
      result: {
        originalId: historyId,
        entry: { who: { kind: "agent", name: "Codex" } },
      },
    });
    await expect(picture).toHaveText("Author history");
    await expect(marker).toBeVisible();
    await expect(mark).toHaveCount(0);
    expect((await read(true)).clipEdits).not.toContainEqual(edit);
    expect(
      (await history(client, "history_redo")).structuredContent,
    ).toMatchObject({
      result: {
        originalId: historyId,
        entry: { who: { kind: "agent", name: "Codex" } },
      },
    });
    await expect(picture).toHaveText("Codex opening");
    await expect(marker).toBeVisible();
    await expect(mark).toBeVisible();
    expect((await read(true)).clipEdits).toContainEqual(edit);

    await page.locator('[data-clip="headline"]').click();
    const change = page
      .getByRole("complementary", { name: "Inspector" })
      .getByRole("button", { name: /^Set text to .*Codex opening/ });
    await expect(change).toBeVisible();
    const clearMark = page
      .getByRole("complementary", { name: "Inspector" })
      .getByRole("button", { name: "Clear mark", exact: true });
    await expect(clearMark).toBeVisible();
    const clearAll = page.getByRole("button", {
      name: "Clear all marks",
    });
    await clearAll.click();
    await expect(clearMark).toHaveCount(0);
    await expect(change).toBeVisible();
    await expect(mark).toHaveCount(0);
    await expect(picture).toHaveText("Codex opening");

    await history(client, "history_undo");
    await expect(picture).toHaveText("Author history");
    await history(client, "history_redo");
    await expect(picture).toHaveText("Codex opening");
    await expect(marker).toBeVisible();
    await expect(mark).toHaveCount(0);
    expect((await read(true)).clipEdits).toContainEqual({
      ...edit,
      accepted: true,
    });
  } finally {
    await Promise.all([client.close(), otherClient.close()]);
  }
});

async function rippleProject(request: APIRequestContext) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Ripple history", width: 640, height: 360, duration: 10 },
      })
    ).json(),
  );
  const api = `/api/cutroom/projects/${project.id}`;
  const source = join(project.path, "index.html");
  const markup = await readFile(source, "utf8");
  await writeFile(
    source,
    markup.replace(
      /<div id="rule"[\s\S]*?<\/div>/,
      '<div id="cut" class="clip" data-start="0" data-duration="1" data-track-index="0">Cut</div>' +
        '<div id="next" class="clip" data-start="2" data-duration="1" data-track-index="0">Next</div>' +
        '<div id="last" class="clip" data-start="4" data-duration="1" data-track-index="0">Last</div>',
    ),
  );
  const read = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${api}/timeline`)).json(),
    );
  const starts = async () =>
    (await read()).timeline.clips
      .filter(({ track }) => track === 0)
      .map(({ id, start, duration }) => [id, start, duration]);
  return { project, read, starts };
}

test("a later MCP trim blocks ripple undo and Undo both reverses the named edits", async ({
  page,
  request,
  baseURL,
}, info) => {
  const { project, read, starts } = await rippleProject(request);
  const original = await starts();
  const client = new Client({ name: "Codex", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
      requestInit: { headers: { origin: baseURL! } },
    }),
  );
  try {
    await page.goto(`/#project/${project.id}`);
    await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
    await page.locator('[data-clip="cut"]').click();
    await page.keyboard.press("Shift+X");
    await expect(page.locator('[data-clip="cut"]')).toHaveCount(0);
    await expect.poll(starts).toEqual([
      ["next", 30, 30],
      ["last", 90, 30],
    ]);
    const agent = await client.callTool({
      name: "timeline_edit",
      arguments: {
        projectId: project.id,
        expectedRevision: (await read()).revision,
        commands: [{ type: "trim", clipId: "last", edge: "end", to: 105 }],
      },
    });
    expect(agent.isError, JSON.stringify(agent.content)).not.toBe(true);
    await expect.poll(starts).toEqual([
      ["next", 30, 30],
      ["last", 90, 15],
    ]);
    await page.keyboard.press("Control+z");
    const toast = page.locator(".toast");
    await expect(toast).toContainText("Codex");
    await expect(toast).toContainText(/trim/i);
    await expect(toast).toContainText(
      "This also takes back the edit by Codex.",
    );
    const both = page.getByRole("button", { name: "Undo both", exact: true });
    await expect(both).toBeVisible();
    await expect(page.locator('[data-clip="cut"]')).toHaveCount(0);
    expect(await starts()).toEqual([
      ["next", 30, 30],
      ["last", 90, 15],
    ]);
    const cut = page.frameLocator("iframe[data-live]").locator("#cut");
    await expect(cut).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("blocked-undo.png") });
    await both.click();
    await expect(page.locator('[data-clip="cut"]')).toBeVisible();
    await expect.poll(starts).toEqual(original);
    await expect(cut).toHaveText("Cut");
    await page.screenshot({ path: info.outputPath("both-edits-undone.png") });

    await page.keyboard.press("Control+Shift+z");
    await expect.poll(starts).toEqual([
      ["next", 30, 30],
      ["last", 90, 30],
    ]);
    await page.keyboard.press("Control+Shift+z");
    await expect.poll(starts).toEqual([
      ["next", 30, 30],
      ["last", 90, 15],
    ]);
  } finally {
    await client.close();
  }
});

test("a cached own undo paints before its POST and reconciles without a timeline GET", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Fast undo", width: 640, height: 360, duration: 10 },
      })
    ).json(),
  );
  const api = `/api/cutroom/projects/${project.id}`;
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  await seekFrame(page, 60);
  const save = page.waitForResponse((response) =>
    response.url().endsWith(`${api}/commands`),
  );
  await page.keyboard.press("m");
  await save;
  const marker = page.getByRole("button", { name: "Marker Marker 1" });
  await expect(marker).toBeVisible();
  await expect
    .poll(() => readRow(page, "Project", /^Undo/))
    .toMatchObject({ label: expect.stringMatching(/marker/) });
  const allowUndo = Promise.withResolvers<void>();
  const allowReads = Promise.withResolvers<void>();
  await page.route(`**${api}/timeline`, async (route) => {
    await allowReads.promise;
    await route.continue();
  });
  await page.route(`**${api}/history/undo`, async (route) => {
    await allowUndo.promise;
    await route.continue();
  });
  try {
    const undo = page.waitForResponse((response) =>
      response.url().endsWith(`${api}/history/undo`),
    );
    await page.keyboard.press("Control+z");
    await expect(marker).toHaveCount(0);
    allowUndo.resolve();
    expect((await undo).ok()).toBe(true);
    await expect
      .poll(() => readRow(page, "Project", /^Redo/))
      .toMatchObject({ enabled: true });
    await expect(marker).toHaveCount(0);
  } finally {
    allowUndo.resolve();
    allowReads.resolve();
  }
});

test("ripple undo restores the cut and preserves the agent's opacity in the rendered picture", async ({
  page,
  request,
  baseURL,
}, info) => {
  const { project, read, starts } = await rippleProject(request);
  const original = await starts();
  const client = new Client({ name: "Codex", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
      requestInit: { headers: { origin: baseURL! } },
    }),
  );
  try {
    await page.goto(`/#project/${project.id}`);
    await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
    await page.locator('[data-clip="cut"]').click();
    await page.keyboard.press("Shift+X");
    await expect.poll(starts).toEqual([
      ["next", 30, 30],
      ["last", 90, 30],
    ]);
    const agent = await client.callTool({
      name: "timeline_edit",
      arguments: {
        projectId: project.id,
        expectedRevision: (await read()).revision,
        commands: [{ type: "setClip", clipId: "last", opacity: 0.4 }],
      },
    });
    expect(agent.isError, JSON.stringify(agent.content)).not.toBe(true);
    const last = page.frameLocator("iframe[data-live]").locator("#last");
    await expect(last).toHaveCSS("opacity", "0.4");
    await page.keyboard.press("Control+z");
    await expect(page.locator('[data-clip="cut"]')).toBeVisible();
    await expect.poll(starts).toEqual(original);
    await seekFrame(page, 125);
    await expect(last).toHaveCSS("opacity", "0.4");
    expect((await read()).agentChanges).toContain("last");
    await page.screenshot({
      path: info.outputPath("ripple-undone-agent-opacity-kept.png"),
    });
  } finally {
    await client.close();
  }
});

test("Skip leaves an outside edit in place and the next Undo targets the older owner edit", async ({
  page,
  request,
}) => {
  const { project, read } = await rippleProject(request);
  const api = `/api/cutroom/projects/${project.id}`;
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  const edit = async (text: string, clipId: string) => {
    const response = await request.post(`${api}/commands`, {
      data: {
        expectedRevision: (await read()).revision,
        commands: [{ type: "setClip", clipId, text }],
      },
    });
    expect(response.ok(), await response.text()).toBe(true);
  };
  await edit("Older owner edit", "next");
  await edit("Owner title", "last");
  const undo = (label: RegExp) =>
    expect
      .poll(() => readRow(page, "Project", /^Undo/))
      .toMatchObject({ label: expect.stringMatching(label) });
  await undo(/Owner title/);
  const file = join(project.path, "index.html");
  await writeFile(
    file,
    (await readFile(file, "utf8")).replace(">Owner title<", ">Outside title<"),
  );
  const last = page.frameLocator("iframe[data-live]").locator("#last");
  await expect(last).toHaveText("Outside title");
  await page.keyboard.press("Control+z");
  await page.getByRole("button", { name: "Skip", exact: true }).click();
  await expect(page.locator(".toast")).toContainText(
    /Kept .*Owner title.*Undo takes back .*Older owner edit/,
  );
  await undo(/Older owner edit/);
  await page.reload();
  await undo(/Older owner edit/);
  await page.keyboard.press("Control+z");
  await expect(
    page.frameLocator("iframe[data-live]").locator("#next"),
  ).toHaveText("Next");
  await expect(last).toHaveText("Outside title");
});

test("author undo processes eleven presses in order while the first response is held", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Undo burst", width: 640, height: 360, duration: 10 },
      })
    ).json(),
  );
  const api = `/api/cutroom/projects/${project.id}`;
  const header = "x-cutroom-history-entry";
  const steps: string[] = [];
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  const changed = Promise.withResolvers<void>();
  onServerEvent(cdp, (_type, data) => {
    if (data.includes('"changed":"outside.txt"')) changed.resolve();
  });
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  for (let index = 0; index < 11; index++) {
    await seekFrame(page, index * 20 + 10);
    const saved = page.waitForResponse((response) =>
      response.url().endsWith(`${api}/commands`),
    );
    await page.keyboard.press("m");
    const id = (await saved).headers()[header];
    if (!id) throw new Error("The marker save did not return an entry ID.");
    steps.unshift(id);
  }
  const markers = page.getByRole("button", { name: /^Marker Marker / });
  await expect(markers).toHaveCount(11);
  const received: string[] = [];
  const firstSeen = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const body = z.object({ expectedEntryId: z.string() });
  await page.route(`**${api}/history/undo`, async (route) => {
    const { expectedEntryId } = body.parse(route.request().postDataJSON());
    received.push(expectedEntryId);
    firstSeen.resolve();
    await release.promise;
    await route.continue();
  });
  // Drain the marker saves' file events before observing the outside write.
  await page.waitForTimeout(750);
  const refreshes: number[] = [];
  page.on("request", (sent) => {
    if (
      sent.method() === "GET" &&
      new URL(sent.url()).pathname === api + "/timeline"
    )
      refreshes.push(received.length);
  });
  try {
    await page.keyboard.press("Control+z");
    await firstSeen.promise;
    for (let index = 1; index < 11; index++) {
      await page.waitForTimeout(100);
      await page.keyboard.press("Control+z");
      if (index === 2) {
        await writeFile(join(project.path, "outside.txt"), "outside");
        await changed.promise;
        // Let the file event reach the editing tab's debounced read with three presses queued.
        await page.waitForTimeout(250);
      }
    }
  } finally {
    release.resolve();
  }
  await expect(markers).toHaveCount(0);
  // The presses show at once; the requests follow one by one.
  await expect.poll(() => received.length).toBe(steps.length);
  expect(received).toEqual(steps);
  expect(
    refreshes[0],
    "the outside update waited for the three accepted presses",
  ).toBeGreaterThanOrEqual(3);
  expect(
    refreshes[0],
    "later presses did not starve the outside update",
  ).toBeLessThan(11);
  await cdp.detach();
  expect(await readFile(join(project.path, "outside.txt"), "utf8")).toBe(
    "outside",
  );
  await expect
    .poll(async () => {
      const response = await request.get(`${api}/timeline`);
      return TimelineViewSchema.parse(await response.json()).timeline.markers
        .length;
    })
    .toBe(0);
});

for (const [name, holdSecondRequest] of [
  ["queued marker undos report an outside title edit", false],
  [
    "queued marker undos report an outside title edit returned by a replay",
    true,
  ],
] as const) {
  test(name, async ({ page, request }) => {
    const projectName = "Undo around a title edit";
    const project = ProjectSchema.parse(
      await (
        await request.post("/api/cutroom/projects", {
          data: { name: projectName, width: 640, height: 360, duration: 10 },
        })
      ).json(),
    );
    const api = `/api/cutroom/projects/${project.id}`;
    const title = page.frameLocator("iframe[data-live]").locator("#headline");
    await page.goto(`/#project/${project.id}`);
    await expect(title).toHaveText(projectName);
    for (const frame of [10, 30, 50]) {
      await seekFrame(page, frame);
      const saved = page.waitForResponse((response) =>
        response.url().endsWith(`${api}/commands`),
      );
      await page.keyboard.press("m");
      expect((await saved).ok()).toBe(true);
    }
    const markers = page.getByRole("button", { name: /^Marker Marker / });
    await expect(markers).toHaveCount(3);
    // Drain notifications from the marker saves before holding the first Undo.
    await page.waitForTimeout(750);

    const answered = Promise.withResolvers<void>();
    const secondRequest = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const releaseSecond = Promise.withResolvers<void>();
    let undos = 0;
    await page.route(`**${api}/history/undo`, async (route) => {
      const index = ++undos;
      if (index === 2 && holdSecondRequest) {
        secondRequest.resolve();
        await releaseSecond.promise;
      }
      if (index !== 1) return route.continue();
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      answered.resolve();
      await releaseFirst.promise;
      await route.fulfill({ response });
    });

    const file = join(project.path, "index.html");
    const outsideTitle = "Title changed on disk";
    const cdp = await page.context().newCDPSession(page);
    const outsideSeen = Promise.withResolvers<void>();
    let outsideSize: number | undefined;
    await cdp.send("Network.enable");
    const fileEvent = z.object({
      changed: z.literal("index.html"),
      version: z.string(),
      timelineSaveEcho: z.undefined().optional(),
    });
    onServerEvent(cdp, (type, data) => {
      if (type !== "message") return;
      const event = fileEvent.safeParse(JSON.parse(data));
      if (!event.success || outsideSize === undefined) return;
      // Match the rewrite rather than an earlier notification for the same file.
      const version = z
        .tuple([z.string(), z.number(), z.number()])
        .parse(JSON.parse(event.data.version));
      if (version[1] === outsideSize) outsideSeen.resolve();
    });
    try {
      await page.keyboard.press("Control+z");
      await answered.promise;
      await page.keyboard.press("Control+z");
      await page.keyboard.press("Control+z");
      if (holdSecondRequest) {
        releaseFirst.resolve();
        await secondRequest.promise;
      }
      const html = await readFile(file, "utf8");
      expect(html).toContain(`>${projectName}</div>`);
      const outside = html.replace(
        `>${projectName}</div>`,
        `>${outsideTitle}</div>`,
      );
      outsideSize = Buffer.byteLength(outside);
      await writeFile(file, outside);
      await outsideSeen.promise;
      // Let the watcher enqueue its read before releasing the held request or response.
      await page.waitForTimeout(250);
    } finally {
      releaseFirst.resolve();
      releaseSecond.resolve();
      await cdp.detach();
    }
    await expect(markers).toHaveCount(0);
    await expect.poll(() => undos).toBe(3);
    await expect(title).toBeVisible();
    await expect(title).toHaveText(outsideTitle);
    await expect(
      page.getByRole("status").filter({ hasText: "Outside edit" }),
    ).toContainText("Outside edit updated 1 clip.");
    expect(await readFile(file, "utf8")).toContain(`>${outsideTitle}</div>`);
    const { timeline } = TimelineViewSchema.parse(
      await (await request.get(`${api}/timeline`)).json(),
    );
    expect(timeline.markers).toHaveLength(0);
  });
}

test("author undo refuses queued presses when another owner edit advances history", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Advanced undo", width: 640, height: 360, duration: 10 },
      })
    ).json(),
  );
  const api = `/api/cutroom/projects/${project.id}`;
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  await seekFrame(page, 60);
  const saved = page.waitForResponse((response) =>
    response.url().endsWith(`${api}/commands`),
  );
  await page.keyboard.press("m");
  const entryId = (await saved).headers()["x-cutroom-history-entry"];
  expect(entryId).toBeTruthy();
  const firstSeen = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const replies: number[] = [];
  const targets: string[] = [];
  const body = z.object({ expectedEntryId: z.string() });
  await page.route(`**${api}/history/undo`, async (route) => {
    targets.push(body.parse(route.request().postDataJSON()).expectedEntryId);
    firstSeen.resolve();
    await release.promise;
    const response = await route.fetch();
    replies.push(response.status());
    await route.fulfill({ response });
  });
  try {
    await page.keyboard.press("Control+z");
    await firstSeen.promise;
    await page.keyboard.press("Control+z");
    const standing = TimelineViewSchema.parse(
      await (await request.get(`${api}/timeline`)).json(),
    );
    const edit = await request.post(`${api}/commands`, {
      data: {
        expectedRevision: standing.revision,
        commands: [
          {
            type: "setClip",
            clipId: "headline",
            text: "An edit from the other tab",
          },
        ],
      },
    });
    expect(edit.ok()).toBe(true);
  } finally {
    release.resolve();
  }
  await expect.poll(() => replies).toEqual([409, 409]);
  expect(targets).toEqual([entryId, entryId]);
  await expect(page.locator(".toast")).toContainText(
    "The next history action changed.",
  );
  await expect(
    page.getByRole("button", { name: "Marker Marker 1" }),
  ).toBeVisible();
  await expect(
    page.frameLocator("iframe[data-live]").locator("#headline"),
  ).toHaveText("An edit from the other tab");
});

test("queued Redo cannot reverse an Undo made in another window after the keypress", async ({
  page,
  request,
}) => {
  const { project, read } = await rippleProject(request);
  const api = `/api/cutroom/projects/${project.id}`;
  for (const change of [
    { type: "setClip", clipId: "last", text: "New ending" },
    { type: "setMarker", frame: 30, name: "First cut" },
  ]) {
    const response = await request.post(`${api}/commands`, {
      data: { expectedRevision: (await read()).revision, commands: [change] },
    });
    expect(response.ok()).toBe(true);
  }
  const undo = () => request.post(`${api}/history/undo`, { data: {} });
  expect((await undo()).ok()).toBe(true);
  await page.goto(`/#project/${project.id}`);
  const ending = page.frameLocator("iframe[data-live]").locator("#last");
  await expect(ending).toHaveText("New ending");

  const sent = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const replies: number[] = [];
  await page.route(`**${api}/history/redo`, async (route) => {
    sent.resolve();
    await release.promise;
    const response = await route.fetch();
    replies.push(response.status());
    await route.fulfill({ response });
  });
  try {
    await page.keyboard.press("Control+Shift+z");
    await sent.promise;
    await page.keyboard.press("Control+Shift+z");
    // Both presses came before the other window undid the ending.
    expect((await undo()).ok()).toBe(true);
  } finally {
    release.resolve();
  }
  await expect.poll(() => replies).toEqual([409, 409]);
  await expect(ending).toHaveText("Last");
  await page.keyboard.press("Control+Shift+z");
  await expect(ending).toHaveText("New ending");
});

test("author undo targets a saved timeline edit before history refreshes", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: {
          name: "Undo before refresh",
          width: 640,
          height: 360,
          duration: 10,
        },
      })
    ).json(),
  );
  const api = `/api/cutroom/projects/${project.id}`;
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  await seekFrame(page, 60);
  const historyRead = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  await page.route(`**${api}/history`, async (route) => {
    historyRead.resolve();
    await resume.promise;
    await route.continue();
  });
  const undo = page.waitForResponse((response) =>
    response.url().endsWith(`${api}/history/undo`),
  );
  try {
    const saved = page.waitForResponse((response) =>
      response.url().endsWith(`${api}/commands`),
    );
    await page.keyboard.press("m");
    const entryId = (await saved).headers()["x-cutroom-history-entry"];
    await historyRead.promise;
    await page.keyboard.press("Control+z");
    resume.resolve();
    const response = await undo;
    expect(response.ok()).toBe(true);
    expect(response.request().postDataJSON()).toMatchObject({
      expectedEntryId: entryId,
    });
    await expect(
      page.getByRole("button", { name: "Marker Marker 1" }),
    ).toHaveCount(0);
  } finally {
    resume.resolve();
  }
});

test("a press refused for an edit the page has not seen leaves the next press working", async ({
  page,
  request,
}) => {
  const { project, read } = await rippleProject(request);
  const api = `/api/cutroom/projects/${project.id}`;
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  const before = await read();
  // Hold history reads so the page presses Undo before it has seen the edit.
  const held = Promise.withResolvers<void>();
  await page.route(
    (url) => url.pathname === `${api}/history`,
    async (route) => {
      if (route.request().method() === "GET") await held.promise;
      await route.continue();
    },
  );
  const response = await request.post(`${api}/commands`, {
    data: {
      expectedRevision: before.revision,
      label: "Unseen title",
      commands: [{ type: "setClip", clipId: "last", text: "Unseen title" }],
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  await page.keyboard.press("Control+z");
  held.resolve();
  await expect(page.locator(".toast")).toContainText(
    "The next history action changed",
  );
  expect((await read()).timeline).not.toEqual(before.timeline);
  await expect
    .poll(() => readRow(page, "Project", /^Undo/))
    .toMatchObject({ label: "Undo Unseen title" });
  await page.keyboard.press("Control+z");
  await expect
    .poll(async () => (await read()).timeline)
    .toEqual(before.timeline);
});

test("Undo pressed while its razor saves takes that razor back at once", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Undo a saving razor", width: 640, height: 360 },
      })
    ).json(),
  );
  const api = `/api/cutroom/projects/${project.id}`;
  const clips = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${api}/timeline`)).json(),
    ).timeline.clips.length;
  const before = await clips();
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  const shownClips = page.locator(
    ".tl-lanes [data-clip], .tl-lanes [data-clip-description]",
  );
  await expect(shownClips).toHaveCount(before);
  await seekFrame(page, 60);
  // At 1,000 clips a razor takes a few hundred milliseconds to save. Hold it longer than that.
  const release = Promise.withResolvers<void>();
  await page.route(`**${api}/commands`, async (route) => {
    await release.promise;
    await route.continue();
  });
  const razors: string[] = [];
  const undos: unknown[] = [];
  page.on("response", (response) => {
    const path = new URL(response.url()).pathname;
    if (path === `${api}/commands`)
      razors.push(response.headers()["x-cutroom-history-entry"] ?? "refused");
    if (path === `${api}/history/undo`)
      undos.push(response.request().postDataJSON());
  });
  try {
    await page.keyboard.press("e");
    await expect(shownClips).toHaveCount(before + 3);
    await page.keyboard.press("Control+z");
    await expect(shownClips).toHaveCount(before);
    // The next razor is made on the timeline without the first one.
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("e");
    await expect(shownClips).toHaveCount(before + 3);
  } finally {
    release.resolve();
  }
  await expect.poll(() => razors.length).toBe(2);
  await expect.poll(() => undos.length).toBe(1);
  expect(razors).not.toContain("refused");
  expect(undos[0]).toMatchObject({ expectedEntryId: razors[0] });
  await expect.poll(clips).toBe(before + 3);
  await expect(page.getByText("changed those clips first")).toHaveCount(0);
});

test("queued Undo presses each show at once while the first is unanswered", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Undo shows", width: 640, height: 360, duration: 10 },
      })
    ).json(),
  );
  const api = `/api/cutroom/projects/${project.id}`;
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  for (const frame of [10, 30, 50]) {
    await seekFrame(page, frame);
    const saved = page.waitForResponse((response) =>
      response.url().endsWith(`${api}/commands`),
    );
    await page.keyboard.press("m");
    await saved;
  }
  const markers = page.getByRole("button", { name: /^Marker Marker / });
  await expect(markers).toHaveCount(3);
  // Hold every Undo answer: at 1,000 clips each takes about 300 ms.
  const release = Promise.withResolvers<void>();
  let answered = 0;
  await page.route(`**${api}/history/undo`, async (route) => {
    await release.promise;
    await route.continue();
    answered++;
  });
  try {
    for (const left of [2, 1, 0]) {
      await page.keyboard.press("Control+z");
      await expect(markers).toHaveCount(left);
    }
    expect(answered).toBe(0);
  } finally {
    release.resolve();
  }
  await expect
    .poll(async () => {
      const response = await request.get(`${api}/timeline`);
      return TimelineViewSchema.parse(await response.json()).timeline.markers
        .length;
    })
    .toBe(0);
  await expect(markers).toHaveCount(0);
});

test("a queued Undo never shows an older edit while history misses this tab's newest", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Stale history", width: 640, height: 360, duration: 10 },
      })
    ).json(),
  );
  const api = `/api/cutroom/projects/${project.id}`;
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  const marker = (n: number) =>
    page.getByRole("button", { name: `Marker Marker ${n}`, exact: true });
  await seekFrame(page, 10);
  const firstRead = page.waitForResponse(
    (response) =>
      response.url().endsWith(`${api}/history`) &&
      response.request().method() === "GET",
  );
  await page.keyboard.press("m");
  await firstRead;
  await seekFrame(page, 30);
  // Markers 2 and 3 save in one burst. The history read after the last save stays out.
  let saves = 0;
  const lastSave = Promise.withResolvers<void>();
  page.on("response", (response) => {
    if (response.url().endsWith(`${api}/commands`) && ++saves === 2)
      lastSave.resolve();
  });
  const historyHeld = Promise.withResolvers<void>();
  const undoHeld = Promise.withResolvers<void>();
  await page.route(`**${api}/history`, async (route) => {
    if (route.request().method() === "GET" && saves === 2)
      await historyHeld.promise;
    await route.continue();
  });
  await page.route(`**${api}/history/undo`, async (route) => {
    await undoHeld.promise;
    await route.continue();
  });
  try {
    await page.keyboard.press("m");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("m");
    await lastSave.promise;
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve)));
    await page.keyboard.press("Control+z");
    await page.keyboard.press("Control+z");
    await expect(marker(3)).toHaveCount(0);
    // The second press waits for its turn to read history rather than guess Marker 1.
    await expect(marker(1)).toHaveCount(1);
  } finally {
    historyHeld.resolve();
    undoHeld.resolve();
  }
  await expect
    .poll(async () => {
      const response = await request.get(`${api}/timeline`);
      return TimelineViewSchema.parse(await response.json()).timeline.markers
        .length;
    })
    .toBe(1);
  await expect(marker(1)).toHaveCount(1);
  await expect(marker(2)).toHaveCount(0);
});

test("Undo of an edit saved without a history entry leaves the edit before it alone", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Unrecorded", width: 640, height: 360, duration: 10 },
      })
    ).json(),
  );
  const api = `/api/cutroom/projects/${project.id}`;
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  const marker = (n: number) =>
    page.getByRole("button", { name: `Marker Marker ${n}`, exact: true });
  await seekFrame(page, 10);
  const firstRead = page.waitForResponse(
    (response) =>
      response.url().endsWith(`${api}/history`) &&
      response.request().method() === "GET",
  );
  await page.keyboard.press("m");
  await firstRead;
  // The second marker saves, but its answer names no history entry.
  const save = Promise.withResolvers<void>();
  await page.route(`**${api}/commands`, async (route) => {
    await save.promise;
    const response = await route.fetch();
    const { "x-cutroom-history-entry": _entry, ...headers } =
      response.headers();
    await route.fulfill({ response, headers });
  });
  let undos = 0;
  await page.route(`**${api}/history/undo`, async (route) => {
    undos++;
    await route.continue();
  });
  try {
    await seekFrame(page, 30);
    await page.keyboard.press("m");
    await expect(marker(2)).toHaveCount(1);
    await page.keyboard.press("Control+z");
    await expect(marker(2)).toHaveCount(0);
  } finally {
    save.resolve();
  }
  await expect(page.locator(".toast")).toContainText("Undo can't take it back");
  await expect(marker(1)).toHaveCount(1);
  await expect(marker(2)).toHaveCount(1);
  expect(undos).toBe(0);
});
