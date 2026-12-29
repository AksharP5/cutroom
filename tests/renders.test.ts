import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  appendFile,
  cp,
  link,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  ExportJobSchema,
  RendersSchema,
  ResolveExportSchema,
} from "../src/shared/export";
import { AGENT_HEADER } from "../src/shared/review";
import { createHyperframesApi } from "../src/server/hyperframes/api";
import {
  createRenderIndex,
  projectOutputs,
} from "../src/server/hyperframes/renders";
import { browserExecutable } from "../src/server/hyperframes/render";
import { createMcpServer } from "../src/server/mcp/server";
import { projectFixture } from "./project-fixture";

/**
 * A render is Cutroom's to list and delete when it sits in the project's `.cutroom/renders`, or
 * when Cutroom recorded publishing it elsewhere and the file is still the one it wrote. Nothing
 * else, however it is named or linked, can be listed or deleted.
 */
test("the renders list holds only files Cutroom wrote, and delete refuses everything else", async () => {
  const root = await mkdtemp(join(tmpdir(), "renders-"));
  try {
    const project = { path: join(root, "project") };
    const renders = join(project.path, ".cutroom", "renders");
    const elsewhere = join(root, "deliveries");
    await mkdir(renders, { recursive: true });
    await mkdir(elsewhere);
    await writeFile(join(project.path, "index.html"), "<html></html>");
    await writeFile(join(renders, "Cut.mp4"), "mp4");
    await writeFile(join(renders, "Cut 00-00-01-00.png"), "png");
    await writeFile(join(renders, "job.meta.json"), "{}");
    // A link in Cutroom's folder must not expose, or delete, what it points to.
    await symlink(join(project.path, "index.html"), join(renders, "Link.mp4"));
    await writeFile(join(elsewhere, "Overlay.mov"), "mov");
    await writeFile(join(elsewhere, "Theirs.mov"), "someone else's");
    const index = createRenderIndex();
    await index.record(project, join(elsewhere, "Overlay.mov"));
    const listed = await index.list(project);
    expect(listed.map((render) => [render.path, render.format])).toEqual(
      expect.arrayContaining([
        [join(renders, "Cut.mp4"), "mp4"],
        [join(elsewhere, "Overlay.mov"), "mov"],
      ]),
    );
    expect(listed).toHaveLength(2);

    for (const path of [
      join(elsewhere, "Theirs.mov"),
      join(renders, "Link.mp4"),
      join(project.path, "index.html"),
    ])
      await expect(index.remove(project, path)).rejects.toThrow(
        "not one of this project's renders",
      );
    expect((await readdir(elsewhere)).sort()).toEqual([
      "Overlay.mov",
      "Theirs.mov",
    ]);
    expect(await readdir(project.path)).toContain("index.html");

    // Once someone else changes the file it is no longer the render Cutroom wrote.
    await appendFile(join(elsewhere, "Overlay.mov"), " edited");
    expect((await index.list(project)).map((render) => render.path)).toEqual([
      join(renders, "Cut.mp4"),
    ]);
    await expect(
      index.remove(project, join(elsewhere, "Overlay.mov")),
    ).rejects.toThrow();
    expect(await readdir(elsewhere)).toContain("Overlay.mov");

    await index.remove(project, join(renders, "Cut.mp4"));
    expect(await readdir(renders)).not.toContain("Cut.mp4");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a staged delivery follows a project rename but neither a new file nor a copy inherits deletion rights", async () => {
  const root = await mkdtemp(join(tmpdir(), "moved-renders-"));
  try {
    const project = { path: join(root, "original") };
    const dir = join(project.path, "renders");
    await mkdir(dir, { recursive: true });
    const index = createRenderIndex();
    const staged = join(dir, ".staged.mp4");
    const movie = join(dir, "moving.mp4");
    const cancelled = join(dir, "cancelled.mp4");
    await writeFile(staged, "finished");
    await index.record(project, movie, staged);
    await index.record(project, cancelled, staged);
    expect(await index.list(project)).toEqual([]);
    await writeFile(cancelled, "personal");
    await link(staged, movie);
    expect(await projectOutputs(project, "renders/moving.mp4")).toEqual(
      new Set(["renders/moving.mp4"]),
    );
    const moved = { path: join(root, "moved") };
    await rename(project.path, moved.path);
    const output = join(moved.path, "renders/moving.mp4");
    expect((await index.list(moved)).map(({ path }) => path)).toEqual([output]);
    expect(await projectOutputs(moved)).toEqual(
      new Set(["renders/moving.mp4"]),
    );
    const copied = { path: join(root, "copy") };
    await cp(moved.path, copied.path, { recursive: true });
    expect(await index.list(copied)).toEqual([]);
    await expect(
      index.remove(copied, join(copied.path, "renders/moving.mp4")),
    ).rejects.toThrow();
    await index.remove(moved, output);
    expect(await index.list(moved)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("legacy package layers are protected without hiding ordinary MOV exports in a Layers folder", async () => {
  const f = await projectFixture();
  try {
    const project = await f.store.create({ name: "Old renders" });
    const oldPackage = join(f.directory, "Old package");
    const layerFolder = join(oldPackage, "Layers");
    const deliveryFolder = join(f.directory, "Layers");
    const layer = join(layerFolder, "V1-2.mov");
    const movie = join(deliveryFolder, "V1-2.mov");
    await mkdir(layerFolder, { recursive: true });
    await mkdir(deliveryFolder);
    await writeFile(join(oldPackage, "Summary.txt"), "Package summary");
    await writeFile(layer, "layer");
    await writeFile(movie, "movie");
    const index = createRenderIndex();
    await index.record(project, layer);
    await index.record(project, movie);
    expect((await index.list(project)).map(({ path }) => path)).toEqual([
      movie,
    ]);
    await expect(index.remove(project, layer)).rejects.toThrow(
      "not one of this project's renders",
    );
    expect(await readdir(layerFolder)).toEqual(["V1-2.mov"]);
  } finally {
    await f.close();
  }
});

test("the open editor sees quick Resolve exports only for its project", async () => {
  const f = await projectFixture();
  const editor = createHyperframesApi(f.store, f.review);
  try {
    const project = await f.store.create({ name: "Interview" });
    const other = await f.store.create({ name: "Interview" });
    await writeFile(
      join(project.path, "index.html"),
      '<main data-composition-id="main" data-width="320" data-height="240" data-fps="24" data-duration="2"></main>',
    );
    const events: string[] = [];
    const unrelated: string[] = [];
    const stop = editor.subscribeExports(project.id, (job) =>
      events.push(job.status),
    );
    const stopOther = editor.subscribeExports(other.id, (job) =>
      unrelated.push(job.status),
    );
    try {
      const response = await editor.request(`/projects/${project.id}/export`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ format: "resolve", directory: f.directory }),
      });
      expect(response.ok, await response.text()).toBe(true);
      expect(events[0]).toBe("rendering");
      expect(events.at(-1)).toBe("complete");
      expect(unrelated).toEqual([]);
    } finally {
      stop();
      stopOther();
    }
  } finally {
    await editor.dispose();
    await f.close();
  }
});

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a damaged render index cannot cost the editor a finished movie or package",
  async () => {
    const f = await projectFixture();
    const editor = createHyperframesApi(f.store, f.review);
    f.app.route("/api", editor);
    try {
      const project = await f.store.create({
        name: "Interview",
        duration: 1,
        width: 320,
        height: 240,
      });
      const index = join(project.path, ".cutroom", "renders.json");
      await mkdir(join(project.path, ".cutroom"), { recursive: true });
      await writeFile(index, "{");
      await Bun.$`ffmpeg -v error -f lavfi -i color=blue:s=320x240:r=30:d=1 -c:v libx264 ${join(project.path, "shot.mp4")}`;
      await writeFile(
        join(project.path, "index.html"),
        `<main data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="1"><video id="shot" src="shot.mp4" muted data-start="0" data-duration="1" data-track-index="0"></video></main>`,
      );
      const deliver = async (format: string) => {
        const response = await f.app.request(
          `/api/projects/${project.id}/export`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ format }),
          },
        );
        expect(response.ok, await response.clone().text()).toBe(true);
        return response.json();
      };
      const { jobId, outputPath } = z
        .object({ jobId: z.string(), outputPath: z.string() })
        .parse(await deliver("mp4"));
      let job;
      do {
        await Bun.sleep(100);
        job = ExportJobSchema.parse(
          await (await f.app.request(`/api/render/${jobId}`)).json(),
        );
      } while (job.status === "rendering");
      expect(job.status, job.error ?? "").toBe("complete");
      await Bun.$`ffmpeg -v error -i ${outputPath} -f null -`;
      const result = ResolveExportSchema.parse(await deliver("resolve"));
      expect(await Bun.file(result.timeline).text()).toContain("shot.mp4");
      expect(await Bun.file(result.summary).exists()).toBe(true);
      expect(await Bun.file(index).text()).toBe("{");
    } finally {
      await editor.dispose();
      await f.close();
    }
  },
  60_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "an export saved to another folder is listed for agents, and only the owner can delete it",
  async () => {
    const f = await projectFixture();
    const editor = createHyperframesApi(f.store, f.review);
    f.app.route("/api", editor);
    const server = createMcpServer({
      fetch: (url, init) => f.app.request(url, init),
    });
    const client = new Client({ name: "renders-test", version: "1" });
    const [local, remote] = InMemoryTransport.createLinkedPair();
    await server.connect(remote);
    await client.connect(local);
    try {
      const p = await f.store.create({
        name: "Delivery",
        duration: 1,
        width: 320,
        height: 240,
      });
      const directory = join(f.directory, "deliveries");
      await mkdir(directory);
      const started = z
        .object({
          structuredContent: z.object({
            result: z.object({ jobId: z.string(), outputPath: z.string() }),
          }),
        })
        .parse(
          await client.callTool({
            name: "export_start",
            arguments: { projectId: p.id, directory, format: "webm" },
          }),
        ).structuredContent.result;
      const status = async () =>
        ExportJobSchema.parse(
          await (await f.app.request(`/api/render/${started.jobId}`)).json(),
        );
      const deadline = Date.now() + 60_000;
      while ((await status()).status === "rendering" && Date.now() < deadline)
        await Bun.sleep(100);
      expect((await status()).status).toBe("complete");

      const listed = RendersSchema.parse(
        z
          .object({ structuredContent: z.object({ result: z.unknown() }) })
          .parse(
            await client.callTool({
              name: "export_list",
              arguments: { projectId: p.id },
            }),
          ).structuredContent.result,
      ).renders;
      expect(listed.map((render) => [render.path, render.format])).toEqual([
        [started.outputPath, "webm"],
      ]);

      const remove = (headers: Record<string, string>) =>
        f.app.request(`/api/projects/${p.id}/exports`, {
          method: "DELETE",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify({ path: started.outputPath }),
        });
      expect((await remove({ [AGENT_HEADER]: "native" })).ok).toBe(false);
      expect(await readdir(directory)).toEqual(["Delivery.webm"]);
      expect((await remove({})).ok).toBe(true);
      expect(await readdir(directory)).toEqual([]);
    } finally {
      await client.close();
      await server.close();
      await editor.dispose();
      await f.close();
    }
  },
  90_000,
);
