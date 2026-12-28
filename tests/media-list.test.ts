import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/server/mcp/server";
import { listMedia } from "../src/server/projects/media";
import { createProjectRoutes } from "../src/server/projects/routes";
import { projectViews } from "../src/server/projects/view";
import { projectFixture } from "./project-fixture";

test("Footage lists each file once per timeline, however many clips cut it", async () => {
  const fixture = await projectFixture();
  try {
    const project = await fixture.store.create({ name: "Many clips" });
    await mkdir(join(project.path, "alt"));
    await mkdir(join(project.path, "compositions"));
    for (const file of ["talk.mp4", "alt/talk.mp4", "music.wav"])
      await writeFile(join(project.path, file), "media");
    const pieces = Array.from(
      { length: 481 },
      (_, index) =>
        `<video id="v${index}" src="talk.mp4" data-start="${index}" data-duration="1"></video><audio id="a${index}" src="talk.mp4" data-start="${index}" data-duration="1"></audio>`,
    ).join("");
    await writeFile(
      join(project.path, "index.html"),
      `<html><body><main data-composition-id="main">${pieces}<template><audio src="music.wav"></audio></template><video id="alt" src="alt/talk.mp4" data-start="0" data-duration="1"></video><audio id="music" src="music.wav" data-start="0" data-duration="1"></audio></main></body></html>`,
    );
    await writeFile(
      join(project.path, "compositions/intro.html"),
      '<html><body><template><main data-composition-id="intro"><video id="i0" data-start="0" data-duration="1"><source src="../talk.mp4"></video><video id="i1" src="../talk.mp4" data-start="1" data-duration="1"></video></main></template><audio src="../music.wav"></audio></body></html>',
    );
    const media = await listMedia(project);
    expect(
      media
        .map(({ sourceFile, mediaPath, label, kind, uses }) => [
          sourceFile,
          mediaPath,
          label,
          kind,
          uses,
        ])
        .sort(),
    ).toEqual([
      ["compositions/intro.html", "talk.mp4", "talk.mp4", "video", 2],
      ["index.html", "alt/talk.mp4", "alt/talk.mp4", "video", 1],
      ["index.html", "music.wav", "music.wav", "audio", 1],
      ["index.html", "talk.mp4", "talk.mp4", "video", 962],
    ]);
    const { server } = createMcpServer({
      fetch: (url, init) => fixture.app.request(url, init),
    });
    const client = new Client({ name: "media-list-test", version: "1" });
    const [local, remote] = InMemoryTransport.createLinkedPair();
    await server.connect(remote);
    await client.connect(local);
    expect(
      await client.callTool({
        name: "media_list",
        arguments: {
          projectId: project.id,
          composition: "compositions/intro.html",
        },
      }),
    ).toMatchObject({
      structuredContent: {
        result: { total: 1, media: [{ mediaPath: "talk.mp4", uses: 2 }] },
      },
    });
    await client.close();
  } finally {
    await fixture.close();
  }
});

test("Footage starts editing proxies only for videos the open timeline plays", async () => {
  const fixture = await projectFixture();
  try {
    const project = await fixture.store.create({ name: "Two timelines" });
    const page = (id: string, body: string) =>
      writeFile(
        join(project.path, `${id}.html`),
        `<html><body><main data-composition-id="${id}" data-duration="2">${body}</main></body></html>`,
      );
    const video = (id: string) =>
      `<video id="${id}" src="${id}.mov" data-start="0" data-duration="1"></video>`;
    await page(
      "index",
      `${video("main")}<div data-composition-src="scene.html" data-start="1" data-duration="1"></div>`,
    );
    await page("scene", video("nested"));
    await page("promo", video("other"));
    for (const file of ["main.mov", "nested.mov", "other.mov"])
      await writeFile(join(project.path, file), "media");
    const started: string[] = [];
    const routes = createProjectRoutes(
      fixture.store,
      fixture.review,
      undefined,
      async (_, path) => {
        started.push(path);
        return null;
      },
    );
    const list = async () => {
      started.length = 0;
      await routes.request(`/projects/${project.id}/media`);
      return started.toSorted();
    };
    expect(await list()).toEqual(["main.mov", "nested.mov"]);
    await projectViews.saveOpen(project, "promo.html");
    expect(await list()).toEqual(["other.mov"]);
  } finally {
    await fixture.close();
  }
});
