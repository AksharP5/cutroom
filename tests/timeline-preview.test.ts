import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { createHyperframesApi } from "../src/server/hyperframes/api";
import { browserExecutable } from "../src/server/hyperframes/render";
import { createProjectStore } from "../src/server/projects/store";
import { createReviewService } from "../src/server/projects/review";

const timeline = (marker: string) =>
  `<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="4">
    <div id="outer" data-composition-id="outer" data-composition-src="scenes/outer.html" data-start="0" data-duration="4" data-media-start="1.5" data-track-index="0"></div>
    <div id="${marker}" class="clip" data-start="0" data-duration="4" data-track-index="1">${marker}</div>
  </main></body></html>`;

test("another timeline previews as its own page with every scene inside, and an unlisted or removed one is not found", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-timeline-preview-"));
  const store = await createProjectStore({ dataDir: root });
  const editor = createHyperframesApi(store, createReviewService(store));
  const app = new Hono().route("/api", editor);
  try {
    const project = await store.create({ name: "Timelines" });
    await mkdir(join(project.path, "scenes"));
    await writeFile(
      join(project.path, "scenes", "outer.html"),
      `<template><main data-composition-id="outer" data-width="320" data-height="240" data-duration="4">
        <div id="inner" data-composition-id="inner" data-composition-src="scenes/inner.html" data-start="0" data-duration="4" data-media-start="0.5" data-track-index="0"></div>
      </main></template>`,
    );
    await writeFile(
      join(project.path, "scenes", "inner.html"),
      `<template><main data-composition-id="inner" data-width="320" data-height="240" data-duration="4"><div id="deep" class="clip" data-start="0" data-duration="4" data-track-index="0">DEEP</div></main></template>`,
    );
    await writeFile(join(project.path, "index.html"), timeline("ORIGINAL"));
    await writeFile(join(project.path, "Copy.html"), timeline("COPY"));
    await writeFile(join(project.path, "notes.html"), "<p>NOTES</p>");

    const open = async (composition: string) => {
      const redirect = await app.request(
        `/api/projects/${project.id}/isolated-preview?document=${encodeURIComponent(composition)}&composition=${encodeURIComponent(composition)}`,
      );
      expect(redirect.status).toBe(302);
      const url = redirect.headers.get("location")!;
      const response = await app.request(url, {
        headers: {
          "sec-fetch-dest": "iframe",
          "sec-fetch-site": "same-origin",
        },
      });
      return { url, response };
    };

    const original = await open("index.html");
    const copy = await open("Copy.html");
    expect(new URL(copy.url).searchParams.get("entry")).toBe("Copy.html");
    expect(copy.response.status).toBe(200);
    expect(copy.response.headers.get("etag")).not.toBe(
      original.response.headers.get("etag"),
    );
    const page = await copy.response.text();
    expect(page).toContain(">COPY<");
    expect(page).toContain(">DEEP<");
    expect(page).not.toContain("ORIGINAL");
    expect(page).not.toContain('data-composition-src="scenes/');
    expect(await original.response.text()).not.toContain(">COPY<");
    // Edits to another timeline reload it whole.
    expect(
      await (await app.request(`${copy.url}&cutroom-status=1`)).json(),
    ).toEqual({ allowed: false });

    const scene = await open("scenes/outer.html");
    expect(new URL(scene.url).pathname).toEndWith(
      "/preview/comp/scenes/outer.html",
    );
    expect(scene.response.status).toBe(200);

    const prefix = copy.url.slice(0, copy.url.indexOf("preview?"));
    for (const entry of [
      "index.html",
      "notes.html",
      "scenes/outer.html",
      "../Copy.html",
    ])
      expect(
        (
          await app.request(
            `${prefix}preview?entry=${encodeURIComponent(entry)}`,
          )
        ).status,
      ).toBe(404);

    await rm(join(project.path, "Copy.html"));
    for (const url of [
      copy.url,
      `/api/projects/${project.id}/preview?entry=Copy.html`,
      (await open("Copy.html")).url,
    ]) {
      const response = await app.request(url);
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain("ORIGINAL");
    }
  } finally {
    await editor.dispose();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "another timeline's frames show the scene inside its scene where that timeline places it",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-timeline-frames-"));
    const store = await createProjectStore({ dataDir: root });
    const editor = createHyperframesApi(store, createReviewService(store));
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 120,
      fetch: new Hono().route("/api", editor).fetch,
    });
    try {
      const project = await store.create({ name: "Timeline frames" });
      await mkdir(join(project.path, "scenes"));
      await writeFile(
        join(project.path, "scenes", "outer.html"),
        `<template><main data-composition-id="outer" data-width="320" data-height="240" data-duration="4">
          <div id="inner" data-composition-id="inner" data-composition-src="scenes/inner.html" data-start="0" data-duration="4" data-track-index="0"></div>
        </main></template>`,
      );
      await writeFile(
        join(project.path, "scenes", "inner.html"),
        `<template><main data-composition-id="inner" data-width="320" data-height="240" data-duration="4"><div id="deep" class="clip" data-start="0" data-duration="4" data-track-index="0" style="position:absolute;inset:0;background:rgb(0,0,255)"></div></main></template>`,
      );
      const timeline = (start: number) =>
        `<!doctype html><html><head><style>html,body{margin:0;overflow:hidden}</style></head><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="4" style="position:relative;width:320px;height:240px;background:rgb(255,255,255)">
          <div id="outer" data-composition-id="outer" data-composition-src="scenes/outer.html" data-start="${start}" data-duration="${4 - start}" data-track-index="0"></div>
        </main></body></html>`;
      await writeFile(join(project.path, "index.html"), timeline(0));
      await writeFile(join(project.path, "Copy.html"), timeline(2));
      const blue = async (composition: string, seconds: number) => {
        const frame = await fetch(
          `${server.url.origin}/api/projects/${project.id}/thumbnail/${composition}?t=${seconds}&format=png&output=source`,
        );
        expect(frame.status, await frame.clone().text()).toBe(200);
        const path = join(root, "frame.png");
        await Bun.write(path, frame);
        const process = Bun.spawn(
          [
            "ffmpeg",
            "-v",
            "error",
            "-i",
            path,
            "-vf",
            "crop=2:2:160:120,format=rgb24",
            "-frames:v",
            "1",
            "-f",
            "rawvideo",
            "pipe:1",
          ],
          { stdout: "pipe" },
        );
        const [red, , blue] = new Uint8Array(
          await new Response(process.stdout).arrayBuffer(),
        );
        return red! < 20 && blue! > 230;
      };
      expect(await blue("index.html", 1)).toBe(true);
      expect(await blue("Copy.html", 1)).toBe(false);
      expect(await blue("Copy.html", 3)).toBe(true);
    } finally {
      await server.stop(true);
      await editor.dispose();
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
