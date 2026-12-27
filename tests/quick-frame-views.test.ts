import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { Hono } from "hono";
import { createHyperframesApi } from "../src/server/hyperframes/api";
import { browserExecutable } from "../src/server/hyperframes/render";
import { createMcpHttpHandler } from "../src/server/mcp/server";
import { createMediaService } from "../src/server/media/service";
import { createReviewService } from "../src/server/projects/review";
import { createProjectStore } from "../src/server/projects/store";
import { createTimelineRoutes } from "../src/server/timeline/routes";

/** The brightness at the middle of a JPEG, 0 to 255. */
async function brightness(jpeg: Uint8Array) {
  const child = Bun.spawn(
    [
      ...["ffmpeg", "-v", "error", "-f", "jpeg_pipe", "-i", "pipe:0"],
      ...["-vf", "crop=iw/2:ih/2,scale=1:1:flags=area,format=gray"],
      ...["-f", "rawvideo", "pipe:1"],
    ],
    { stdin: jpeg, stdout: "pipe" },
  );
  return (await new Response(child.stdout).bytes())[0]!;
}

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "timeline_view reads small views from ready editing copies, on the source's exact frames",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-quick-views-"));
    const store = await createProjectStore({
      dataDir: root,
      projectsDir: join(root, "projects"),
    });
    const review = createReviewService(store);
    const media = createMediaService();
    const api = createHyperframesApi(store, review, media);
    const app = new Hono()
      .route("/api", api)
      .route("/api/cutroom", createTimelineRoutes(store, review));
    const loaded = new Set<string>();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 120,
      fetch(request) {
        const { pathname, searchParams } = new URL(request.url);
        if (pathname.endsWith(".mp4"))
          loaded.add(
            `${pathname.split("/").at(-1)} ${searchParams.has("cutroom-copy") ? "copy" : "source"}`,
          );
        return app.fetch(request);
      },
    });
    const mcp = createMcpHttpHandler({ baseUrl: server.url.origin });
    app.all("/mcp", (c) => mcp(c.req.raw));
    const client = new Client({ name: "quick-views-test", version: "1" });
    try {
      const project = await store.create({ name: "Quick views" });
      // Every frame is brighter than the one before, by more than a copy's rounding.
      for (const name of ["sized", "loose"])
        expect(
          await Bun.spawn([
            ...["ffmpeg", "-v", "error", "-f", "lavfi", "-i"],
            "color=black:size=1280x720:rate=30:duration=1,format=yuv420p,geq=lum='20+7*N':cb=128:cr=128",
            ...["-c:v", "libx264", "-preset", "ultrafast", "-qp", "10"],
            join(project.path, `${name}.mp4`),
          ]).exited,
        ).toBe(0);
      const box = "position:absolute;inset:0;width:100%;height:100%";
      await writeFile(
        join(project.path, "index.html"),
        `<!doctype html><html><head><style>#loose{position:absolute;left:0;top:0}</style></head>
        <body><main data-composition-id="main" data-width="1280" data-height="720" data-fps="30" data-duration="2" style="position:relative;width:1280px;height:720px;overflow:hidden">
        <video id="one" src="sized.mp4" muted data-start="0" data-duration="0.5" data-media-start="0.5" data-track-index="0" style="${box}"></video>
        <video id="two" src="sized.mp4" muted data-start="0.5" data-duration="0.5" data-media-start="0" data-track-index="0" style="${box}"></video>
        <video id="loose" src="loose.mp4" muted data-start="1" data-duration="0.5" data-media-start="0" data-track-index="0"></video>
        <div id="scene" data-composition-id="card" data-composition-src="card.html" data-start="1.5" data-duration="0.5" data-track-index="0" style="${box}"></div>
        </main></body></html>`,
      );
      await writeFile(
        join(project.path, "card.html"),
        `<!doctype html><html><body><template><div data-composition-id="card" data-width="1280" data-height="720" data-fps="30" data-duration="0.5" style="position:relative;width:1280px;height:720px">
        <video id="inner" src="sized.mp4" muted data-start="0" data-duration="0.5" data-media-start="0" data-track-index="0" style="${box}"></video>
        </div></template></body></html>`,
      );
      await client.connect(
        new StreamableHTTPClientTransport(new URL("/mcp", server.url)),
      );
      const view = async (args: Record<string, unknown>) => {
        const { content, isError } = CallToolResultSchema.parse(
          await client.callTool({
            name: "timeline_view",
            arguments: { projectId: project.id, ...args },
          }),
        );
        if (isError) throw new Error(JSON.stringify(content));
        const last = content.at(-1);
        return {
          levels: await Promise.all(
            content.flatMap((block) =>
              block.type === "image"
                ? [brightness(Buffer.from(block.data, "base64"))]
                : [],
            ),
          ),
          note:
            last?.type === "text" && !last.text.startsWith("Frame ")
              ? last.text
              : null,
        };
      };
      for (const file of ["sized.mp4", "loose.mp4"])
        for (const deadline = Date.now() + 20_000; ; await Bun.sleep(50)) {
          if ((await media.request(project, file, "scrub")).artifact) break;
          if (Date.now() > deadline) throw new Error("No editing copy.");
        }

      const frames = [0, 1, 13, 14, 15, 16, 29];
      const quick = await view({ frames, width: 480 });
      expect(quick.note).toBe(
        "Read from smaller editing copies: sized.mp4. Pass source: true for the original files.",
      );
      expect([...loaded]).toEqual(["sized.mp4 copy"]);
      loaded.clear();
      expect((await view({ frame: 50, width: 480 })).note).toBeNull();
      expect([...loaded]).toContain("sized.mp4 source");
      loaded.clear();
      const scene = await view({
        composition: "card.html",
        frame: 5,
        width: 480,
      });
      expect(scene.note).toContain("sized.mp4");
      expect([...loaded]).toEqual(["sized.mp4 copy"]);
      const original = await view({ frames, width: 480, source: true });
      expect(original.note).toBeNull();
      for (const [index, level] of quick.levels.entries())
        expect(Math.abs(level - original.levels[index]!)).toBeLessThan(3);
      expect(original.levels[1]! - original.levels[0]!).toBeGreaterThan(5);
      expect(original.levels[4]!).toBeLessThan(original.levels[3]! - 100);

      // The copy is 960 pixels wide, and levels come from the full picture.
      expect((await view({ frame: 2, width: 961 })).note).toBeNull();
      expect((await view({ frame: 2 })).note).toBeNull();
      // A video sized by its own pixels would shrink with its copy, so it stays on the source.
      const loose = await view({ frame: 35, width: 480 });
      expect(loose.note).toBeNull();
      expect(loose.levels).toEqual(
        (await view({ frame: 35, width: 480, source: true })).levels,
      );
    } finally {
      await client.close();
      await api.dispose();
      await server.stop(true);
      await media.dispose();
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  60000,
);
