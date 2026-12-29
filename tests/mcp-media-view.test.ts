import { expect, test } from "bun:test";
import { mkdir, readFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { createMediaRoutes } from "../src/server/media/routes";
import {
  createMcpHttpHandler,
  createMcpServer,
} from "../src/server/mcp/server";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { projectFixture } from "./project-fixture";

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "media_view returns source pictures in request order before a clip is placed",
  async () => {
    const fixture = await projectFixture();
    const media = createMediaRoutes(fixture.store);
    fixture.app.route("/api/cutroom", media);
    fixture.app.route(
      "/api/cutroom",
      createTimelineRoutes(fixture.store, fixture.review),
    );
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: createMcpHttpHandler({
        fetch: (url, init) => fixture.app.request(url, init),
      }),
    });
    const client = new Client({ name: "media-view-test", version: "1" });
    try {
      const project = await fixture.store.create({ name: "Unused footage" });
      const path = "assets/red and blue.mp4";
      await mkdir(join(project.path, "assets"), { recursive: true });
      await mkdir(join(project.path, "trash"));
      const outside = join(fixture.directory, "outside.mp4");
      const generated = Bun.spawnSync([
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=red:s=160x90:r=10:d=1",
        "-f",
        "lavfi",
        "-i",
        "color=blue:s=160x90:r=10:d=1",
        "-filter_complex",
        "[0:v][1:v]concat=n=2:v=1:a=0",
        "-c:v",
        "libx264",
        "-threads",
        "1",
        outside,
      ]);
      expect(generated.stderr.toString()).toBe("");
      expect(generated.exitCode).toBe(0);
      await Bun.write(join(project.path, path), Bun.file(outside));
      await Bun.write(
        join(project.path, "trash/removed.mp4"),
        Bun.file(outside),
      );
      await symlink(outside, join(project.path, "assets/outside.mp4"));
      await symlink(
        "../trash/removed.mp4",
        join(project.path, "assets/removed.mp4"),
      );

      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${server.port}/mcp`),
        ),
      );
      const call = async (name: string, args = {}) =>
        CallToolResultSchema.parse(
          await client.callTool({
            name,
            arguments: { projectId: project.id, ...args },
          }),
        );
      const source = await readFile(join(project.path, "index.html"), "utf8");
      const timeline = await call("timeline_read");
      const history = await call("history_list");
      expect(timeline.isError).toBeUndefined();
      expect(history.isError).toBeUndefined();
      expect(timeline.structuredContent).toMatchObject({
        result: { timeline: { clips: [] } },
      });

      const view = await call("media_view", { path, times: [1.6, 0.25] });
      expect(view.isError).toBeUndefined();
      const colors = view.content.map((block) => {
        if (block.type === "text") return block.text;
        if (block.type !== "image") throw new Error("Expected an MCP image.");
        expect(block.mimeType).toBe("image/jpeg");
        const decoded = Bun.spawnSync(
          [
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "jpeg_pipe",
            "-i",
            "pipe:0",
            "-frames:v",
            "1",
            "-vf",
            "scale=1:1",
            "-pix_fmt",
            "rgb24",
            "-f",
            "rawvideo",
            "pipe:1",
          ],
          { stdin: Buffer.from(block.data, "base64") },
        );
        expect(decoded.stderr.toString()).toBe("");
        expect(decoded.exitCode).toBe(0);
        const [r = 0, , b = 0] = decoded.stdout;
        return r > 200 && b < 30
          ? "red"
          : b > 200 && r < 30
            ? "blue"
            : "unexpected color";
      });
      expect(colors).toEqual([
        "blue",
        "Requested source time: 1.6s",
        "red",
        "Requested source time: 0.25s",
      ]);
      expect(
        (await call("media_view", { path, time: 0 })).content[0]?.type,
      ).toBe("image");
      for (const args of [
        { path, time: 2 },
        { path, time: 0, times: [1] },
        { path, times: Array.from({ length: 9 }, () => 0) },
        { path: "assets/outside.mp4", time: 0 },
        { path: "assets/removed.mp4", time: 0 },
        { path: "trash/removed.mp4", time: 0 },
      ]) {
        const result = await call("media_view", args);
        expect(result.isError).toBe(true);
        expect(result.content.every(({ type }) => type === "text")).toBe(true);
      }
      expect(await readFile(join(project.path, "index.html"), "utf8")).toBe(
        source,
      );
      expect((await call("timeline_read")).structuredContent).toEqual(
        timeline.structuredContent,
      );
      expect((await call("history_list")).structuredContent).toEqual(
        history.structuredContent,
      );
    } finally {
      await client.close();
      await server.stop(true);
      await media.dispose();
      await fixture.close();
    }
  },
  15_000,
);

test("cancelling media_files stops the remaining probes on the page", async () => {
  const files = Array.from({ length: 100 }, (_, i) => `take-${i}.mp4`);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let probes = 0;
  const server = createMcpServer({
    fetch: async (url) => {
      if (url.endsWith("/projects/test"))
        return Response.json({
          files,
          fileVersions: Object.fromEntries(files.map((path) => [path, "one"])),
        });
      probes++;
      started.resolve();
      await release.promise;
      return Response.json({ bytes: 1 });
    },
  });
  const client = new Client({ name: "cancel-list", version: "1" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(remote);
  await client.connect(local);
  try {
    const cancel = new AbortController();
    const result = client.callTool(
      { name: "media_files", arguments: { projectId: "test" } },
      undefined,
      { signal: cancel.signal },
    );
    await started.promise;
    cancel.abort();
    await expect(result).rejects.toThrow();
    const inFlight = probes;
    release.resolve();
    await Bun.sleep(0);
    expect(probes).toBe(inFlight);
  } finally {
    release.resolve();
    await client.close();
    await server.close();
  }
});

test("cancelling media_view stops polling an unfinished preview", async () => {
  const controller = new AbortController();
  const firstPoll = Promise.withResolvers<AbortSignal>();
  let requests = 0;
  const { server } = createMcpServer({
    fetch: (_url, init) => {
      requests++;
      if (init?.signal) firstPoll.resolve(init.signal);
      return new Response(null, { status: 202 });
    },
  });
  const client = new Client({ name: "media-cancel-test", version: "1" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const call = client.callTool(
      {
        name: "media_view",
        arguments: { projectId: "test", path: "shot.mp4", times: [0, 1] },
      },
      undefined,
      { signal: controller.signal },
    );
    const signal = await firstPoll.promise;
    controller.abort();
    await expect(call).rejects.toThrow();
    await Bun.sleep(300);
    expect(signal.aborted).toBe(true);
    expect(requests).toBe(1);
  } finally {
    await client.close();
    await server.close();
  }
});

test("audio_loudness returns the mix's figures as a result, and stops the scan when cancelled", async () => {
  const report = { lufs: -16, range: 4, truePeak: -1.2 };
  const controller = new AbortController();
  const polled = Promise.withResolvers<AbortSignal | null | undefined>();
  let done = true;
  const { server } = createMcpServer({
    fetch: async (_url, init) => {
      if (done) return Response.json(report);
      polled.resolve(init?.signal);
      await Bun.sleep(20);
      return new Response(null, { status: 202 });
    },
  });
  const client = new Client({ name: "loudness-test", version: "1" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(remote);
  await client.connect(local);
  const measure = (signal?: AbortSignal) =>
    client.callTool(
      { name: "audio_loudness", arguments: { projectId: "test" } },
      undefined,
      { signal },
    );
  try {
    expect((await measure()).structuredContent).toEqual({ result: report });
    done = false;
    const call = measure(controller.signal);
    const signal = await polled.promise;
    controller.abort();
    await expect(call).rejects.toThrow();
    await Bun.sleep(5);
    expect(signal?.aborted).toBe(true);
  } finally {
    done = true;
    await client.close();
    await server.close();
  }
});
