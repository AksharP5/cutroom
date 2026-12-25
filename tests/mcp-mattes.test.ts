import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { createApp } from "../src/server/app";
import { createHyperframesApi } from "../src/server/hyperframes/api";
import { browserExecutable } from "../src/server/hyperframes/render";
import { createMcpHttpHandler } from "../src/server/mcp/server";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { createMatteRoutes } from "../src/server/matte/routes";
import { createMatteService } from "../src/server/matte/service";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { projectFixture } from "./project-fixture";

const tools = !!Bun.which("ffmpeg") && !!Bun.which("ffprobe");

test.skipIf(!tools)(
  "an agent removes a clip's background, polls matte_status until it is ready, and reads it back",
  async () => {
    const fixture = await projectFixture();
    const timeline = createTimelineRoutes(fixture.store, fixture.review);
    const cache = join(fixture.store.dataDir, "cache");
    const runtime = join(cache, "node_modules", "onnxruntime-node");
    await mkdir(runtime, { recursive: true });
    await writeFile(join(runtime, "package.json"), "{}");
    await writeFile(join(cache, "weights.onnx"), "stub");
    const mattes = createMatteService({
      model: { weights: join(cache, "weights.onnx"), runtime: cache },
      segmenter: new URL("./fixtures/stub-segmenter.ts", import.meta.url),
      modelFile: {
        url: "http://127.0.0.1:9/never",
        bytes: 4,
        sha256: new Bun.CryptoHasher("sha256").update("stub").digest("hex"),
      },
    });
    fixture.app.route("/api/cutroom", timeline);
    fixture.app.route(
      "/api/cutroom",
      createMatteRoutes(fixture.store, timeline.timelineSnapshot, mattes),
    );
    const project = await fixture.store.create({ name: "Mattes" });
    const ffmpeg = Bun.spawn(
      [
        ...["ffmpeg", "-v", "error", "-y", "-f", "lavfi"],
        ...["-i", "color=red:s=64x64:r=30:d=3"],
        ...["-c:v", "libx264", "-pix_fmt", "yuv420p"],
        join(project.path, "talk.mp4"),
      ],
      { stderr: "pipe" },
    );
    expect(await ffmpeg.exited).toBe(0);
    await writeFile(
      join(project.path, "index.html"),
      '<main data-composition-id="main" data-duration="2" data-fps="30"><video id="talk" muted src="talk.mp4" data-start="0" data-duration="1" data-media-start="1" data-track-index="0"></video></main>',
    );
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: createMcpHttpHandler({
        fetch: (url, init) => fixture.app.request(url, init),
      }),
    });
    const client = new Client({ name: "matte-test", version: "1" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${server.port}/mcp`),
        ),
      );
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const answer = await client.callTool({
          name,
          arguments: { projectId: project.id, ...args },
        });
        expect(answer.isError, JSON.stringify(answer.content)).not.toBe(true);
        return z
          .object({ structuredContent: z.object({ result: z.unknown() }) })
          .parse(answer).structuredContent.result;
      };
      const before = TimelineViewSchema.parse(await call("timeline_read"));
      expect(before.timeline.clips[0]!.background).toBeNull();

      const edited = await call("timeline_edit", {
        expectedRevision: before.revision,
        commands: [
          {
            type: "setClip",
            clipId: "talk",
            background: { mode: "remove" },
          },
        ],
      });
      // The edit lands at once; its reply says where the job is.
      expect(edited).toMatchObject({
        background: {
          talk: {
            mode: "remove",
            state: expect.stringMatching(/^(waiting|running|ready)$/),
          },
        },
      });

      const ready = async () =>
        z
          .object({ clips: z.record(z.string(), z.unknown()) })
          .parse(await call("matte_status")).clips.talk;
      // Polled as an agent polls export_status.
      let state = await ready();
      for (
        let tries = 0;
        tries < 150 &&
        !z.object({ state: z.literal("ready") }).safeParse(state).success;
        tries++
      ) {
        await Bun.sleep(100);
        state = await ready();
      }
      expect(state).toEqual({
        mode: "remove",
        state: "ready",
        shrink: 1,
        soften: 1,
      });
      const after = await call("timeline_read");
      expect(after).toMatchObject({
        timeline: {
          clips: [
            {
              id: "talk",
              background: {
                mode: "remove",
                state: "ready",
                shrink: 1,
                soften: 1,
              },
            },
          ],
        },
      });
    } finally {
      await client.close();
      server.stop(true);
      await mattes.close();
      await fixture.close();
    }
  },
);

test("in the whole app, an agent's matte writes reach the matte routes rather than the agents' guard", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-matte-agent-"));
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  });
  const port = probe.port;
  await probe.stop(true);
  const runtime = await createApp({
    dataDir: root,
    projectsDir: join(root, "projects"),
    port,
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch: runtime.app.fetch,
  });
  const client = new Client({ name: "matte-agent-test", version: "1" });
  try {
    const project = await runtime.projects.create({ name: "Matte agent" });
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${port}/mcp`),
      ),
    );
    const answer = await client.callTool({
      name: "matte_cancel",
      arguments: { projectId: project.id, jobId: "missing" },
    });
    // The agent guard answers 409 for routes mounted after it; the matte route answers 404.
    expect(JSON.stringify(answer.content)).toContain(
      "That matte job is not running.",
    );
  } finally {
    await client.close();
    await server.stop(true);
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(!tools)(
  "an agent's Remove on a clip whose matte failed runs it again",
  async () => {
    const fixture = await projectFixture();
    const timeline = createTimelineRoutes(fixture.store, fixture.review);
    const cache = join(fixture.store.dataDir, "cache");
    await mkdir(join(cache, "node_modules", "onnxruntime-node"), {
      recursive: true,
    });
    await writeFile(
      join(cache, "node_modules", "onnxruntime-node", "package.json"),
      "{}",
    );
    await writeFile(join(cache, "weights.onnx"), "stub");
    const mattes = createMatteService({
      model: { weights: join(cache, "weights.onnx"), runtime: cache },
      segmenter: new URL("./fixtures/stub-segmenter.ts", import.meta.url),
      modelFile: {
        url: "http://127.0.0.1:9/never",
        bytes: 4,
        sha256: new Bun.CryptoHasher("sha256").update("stub").digest("hex"),
      },
    });
    fixture.app.route("/api/cutroom", timeline);
    fixture.app.route(
      "/api/cutroom",
      createMatteRoutes(fixture.store, timeline.timelineSnapshot, mattes),
    );
    const project = await fixture.store.create({ name: "Retry" });
    expect(
      await Bun.spawn(
        [
          ...["ffmpeg", "-v", "error", "-y", "-f", "lavfi"],
          ...["-i", "color=red:s=64x64:r=30:d=3"],
          ...["-c:v", "libx264", "-pix_fmt", "yuv420p"],
          join(project.path, "talk.mp4"),
        ],
        { stderr: "pipe" },
      ).exited,
    ).toBe(0);
    await writeFile(
      join(project.path, "index.html"),
      '<main data-composition-id="main" data-duration="2" data-fps="30"><video id="talk" muted src="talk.mp4" data-start="0" data-duration="1" data-media-start="1" data-track-index="0" data-cutroom-matte="shrink:1;soften:1"></video></main>',
    );
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: createMcpHttpHandler({
        fetch: (url, init) => fixture.app.request(url, init),
      }),
    });
    const client = new Client({ name: "matte-retry-test", version: "1" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${server.port}/mcp`),
        ),
      );
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const answer = await client.callTool({
          name,
          arguments: { projectId: project.id, ...args },
        });
        expect(answer.isError, JSON.stringify(answer.content)).not.toBe(true);
        return z
          .object({ structuredContent: z.object({ result: z.unknown() }) })
          .parse(answer).structuredContent.result;
      };
      const state = async () =>
        z
          .object({
            clips: z.record(z.string(), z.object({ state: z.string() })),
          })
          .parse(await call("matte_status")).clips.talk!.state;
      const settle = async (wanted: string) => {
        for (let tries = 0; tries < 150 && (await state()) !== wanted; tries++)
          await Bun.sleep(100);
        return state();
      };
      process.env.STUB_SEGMENTER_FAIL = "1";
      try {
        await fixture.request(
          `/projects/${project.id}/mattes/sync?composition=index.html`,
          "POST",
        );
        expect(await settle("failed")).toBe("failed");
      } finally {
        delete process.env.STUB_SEGMENTER_FAIL;
      }
      const view = TimelineViewSchema.parse(await call("timeline_read"));
      await call("timeline_edit", {
        expectedRevision: view.revision,
        commands: [
          {
            type: "setClip",
            clipId: "talk",
            background: { mode: "remove" },
          },
        ],
      });
      expect(await settle("ready")).toBe("ready");
    } finally {
      await client.close();
      server.stop(true);
      await mattes.close();
      await fixture.close();
    }
  },
);

test.skipIf(!tools || !browserExecutable())(
  "saved frames show the cutout an export draws, and say when its matte is not ready",
  async () => {
    const fixture = await projectFixture();
    const timeline = createTimelineRoutes(fixture.store, fixture.review);
    const cache = join(fixture.store.dataDir, "cache");
    const runtime = join(cache, "node_modules", "onnxruntime-node");
    await mkdir(runtime, { recursive: true });
    await writeFile(join(runtime, "package.json"), "{}");
    const weights = join(cache, "weights.onnx");
    const mattes = createMatteService({
      model: { weights, runtime: cache },
      segmenter: new URL("./fixtures/stub-segmenter.ts", import.meta.url),
      modelFile: {
        url: "http://127.0.0.1:9/never",
        bytes: 4,
        sha256: new Bun.CryptoHasher("sha256").update("stub").digest("hex"),
      },
    });
    const editor = createHyperframesApi(
      fixture.store,
      fixture.review,
      undefined,
      undefined,
      mattes,
    );
    const { app } = fixture;
    app
      .route("/api", editor)
      .route("/api/cutroom", timeline)
      .route(
        "/api/cutroom",
        createMatteRoutes(fixture.store, timeline.timelineSnapshot, mattes),
      );
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 120,
      fetch: app.fetch,
    });
    const mcp = createMcpHttpHandler({ baseUrl: server.url.origin });
    app.all("/mcp", (c) => mcp(c.req.raw));
    const client = new Client({ name: "cutout-test", version: "1" });
    const project = await fixture.store.create({ name: "Cutout" });
    const run = async (args: string[], input?: Uint8Array) => {
      const child = Bun.spawn(["ffmpeg", "-v", "error", ...args], {
        stdin: input ?? "ignore",
        stdout: "pipe",
      });
      const bytes = await new Response(child.stdout).bytes();
      expect(await child.exited).toBe(0);
      return bytes;
    };
    try {
      // A red block, the subject, moves down a dark green background.
      await run([
        ...["-f", "lavfi", "-i", "color=0x004000:s=180x320:r=30:d=2"],
        ...["-f", "lavfi", "-i", "color=red:s=90x100:r=30:d=2"],
        "-filter_complex",
        "[0][1]overlay=45:40+n*2:shortest=1:format=rgb,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv",
        ...["-c:v", "libx264", "-crf", "4"],
        join(project.path, "talk.mp4"),
      ]);
      await writeFile(
        join(project.path, "index.html"),
        '<!doctype html><html><head><style>html,body{margin:0}</style></head><body><main data-composition-id="main" data-width="180" data-height="320" data-duration="2" data-fps="30"><div id="words" class="clip" data-start="0" data-duration="2" data-track-index="0" style="position:absolute;inset:0;background:#2040e0"></div><video id="talk" muted src="talk.mp4" data-start="0" data-duration="1" data-media-start="0.5" data-track-index="1" data-cutroom-matte="shrink:1;soften:1" style="position:absolute;inset:0;width:100%;height:100%"></video></main></body></html>',
      );
      await client.connect(
        new StreamableHTTPClientTransport(new URL("/mcp", server.url)),
      );
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const answer = await client.callTool({
          name,
          arguments: { projectId: project.id, ...args },
        });
        const content = z
          .array(
            z.object({
              text: z.string().optional(),
              data: z.string().optional(),
            }),
          )
          .parse(answer.content);
        return {
          failed: answer.isError === true,
          text: JSON.stringify(content.map(({ text }) => text)),
          image: content.find(({ data }) => data)?.data,
        };
      };
      const sync = () =>
        fetch(
          new URL(
            `/api/cutroom/projects/${project.id}/mattes/sync?composition=index.html`,
            server.url,
          ),
          { method: "POST" },
        );
      expect((await sync()).ok).toBe(true);
      const uncut = await call("timeline_view", { frame: 10 });
      expect(uncut.text).toContain("Background still shown on V2: talk.mp4");
      const refused = await call("export_frame", { frame: 10 });
      expect(refused.failed).toBe(true);
      expect(refused.text).toContain("background removal needs its model");

      await writeFile(weights, "stub");
      expect((await sync()).ok).toBe(true);
      for (
        let tries = 0;
        tries < 150 &&
        !(await call("matte_status")).text.includes('\\"state\\":\\"ready');
        tries++
      )
        await Bun.sleep(100);
      const cut = await call("timeline_view", { frame: 10 });
      expect(cut.text).not.toContain("Background still shown");
      expect(cut.image).not.toBe(uncut.image);
      const post = async (route: string, body: object) => {
        const reply = await fetch(
          new URL(`/api/projects/${project.id}/${route}`, server.url),
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          },
        );
        expect(reply.ok, await reply.clone().text()).toBe(true);
        return reply.json();
      };
      const still = z
        .object({ path: z.string() })
        .parse(await post("still", { frame: 10 }));
      const { jobId } = z.object({ jobId: z.string() }).parse(
        await post("export", {
          range: { start: 0, end: 30 },
          quality: "high",
          directory: project.path,
          filename: "cutout.mp4",
        }),
      );
      const progress = await fetch(
        new URL(`/api/render/${jobId}/progress`, server.url),
      );
      expect(await progress.text()).toContain('"status":"complete"');
      const raw = ["-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"];
      const saved = await run(["-i", still.path, ...raw]);
      const exported = await run([
        ...["-i", join(project.path, "cutout.mp4")],
        ...["-vf", "select=eq(n\\,10)", "-frames:v", "1", ...raw],
      ]);
      const at = (x: number, y: number) => [
        ...saved.subarray((y * 180 + x) * 3, (y * 180 + x) * 3 + 3),
      ];
      // The layer below shows where the green background was, and the subject stays.
      expect(at(10, 300)).toEqual([32, 64, 224]);
      expect(at(90, 150)[0]).toBeGreaterThan(230);
      const difference =
        saved.reduce(
          (total, value, index) => total + Math.abs(value - exported[index]!),
          0,
        ) / saved.length;
      expect(difference).toBeLessThan(2);
    } finally {
      await client.close();
      await editor.dispose();
      await server.stop(true);
      await mattes.close();
      await fixture.close();
    }
  },
  90_000,
);
