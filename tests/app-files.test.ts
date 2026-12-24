import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server/app";

test("the browser keeps the editor's built files, but asks for its page again after an update", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-app-files-"));
  const staticDir = join(root, "dist");
  await mkdir(join(staticDir, "assets"), { recursive: true });
  await writeFile(join(staticDir, "index.html"), "<!doctype html>");
  await writeFile(join(staticDir, "assets/index-a1b2c3.js"), "export {};");
  const { app, dispose } = await createApp({
    dataDir: join(root, "data"),
    projectsDir: join(root, "projects"),
    port: 4317,
    staticDir,
  });
  try {
    const cached = async (path: string) =>
      (await app.request(`http://127.0.0.1:4317${path}`)).headers.get(
        "cache-control",
      );
    expect(await cached("/assets/index-a1b2c3.js")).toContain("immutable");
    expect(await cached("/")).toBe("no-cache");
    // An older page can ask for a file the update removed. It gets the page, which must not stay.
    expect(await cached("/assets/index-gone.js")).toBe("no-cache");
  } finally {
    await dispose();
    await rm(root, { recursive: true, force: true });
  }
});
