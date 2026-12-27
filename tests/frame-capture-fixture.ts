import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { createHyperframesApi } from "../src/server/hyperframes/api";
import { createMcpHttpHandler } from "../src/server/mcp/server";
import { createReviewService } from "../src/server/projects/review";
import { createProjectStore } from "../src/server/projects/store";
import { createTimelineRoutes } from "../src/server/timeline/routes";

export async function captureFixture({ neverReady = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "cutroom-frame-seek-"));
  const store = await createProjectStore({ dataDir: root });
  const project = await store.create({
    name: "Frame seek",
    width: 320,
    height: 240,
    duration: 3,
  });
  await writeFile(join(project.path, "scene.json"), "{}");
  await copyFile(
    Bun.resolveSync("gsap/dist/gsap.min.js", import.meta.dir),
    join(project.path, "gsap.min.js"),
  );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>
      html,body{margin:0}#swatch{position:absolute;inset:0;background:red;color:white;font:48px sans-serif}
    </style><script src="gsap.min.js"></script></head>
    <body><main data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="3">
      <div id="swatch" class="clip" data-start="0" data-duration="3" data-track-index="0">0</div>
    </main><script>
      window.__hf ??= {};
      window.__hf.buildReady = {scene: fetch("scene.json").then(response => response.json()).then(() => {
        if (${neverReady}) return new Promise(() => {});
        window.__timelines.main = gsap.timeline({paused:true})
          .set("#swatch", {backgroundColor:"red", textContent:"0"}, 0)
          .set("#swatch", {backgroundColor:"lime", textContent:"30"}, 1)
          .set("#swatch", {backgroundColor:"blue", textContent:"60"}, 2)
          .to({}, {duration:1}, 2);
      })};
    </script></body></html>`,
  );
  const review = createReviewService(store);
  const api = createHyperframesApi(store, review);
  const app = new Hono()
    .route("/api", api)
    .route("/api/cutroom", createTimelineRoutes(store, review));
  let rejectSetup = false;
  const sceneRequested = Promise.withResolvers<void>();
  const mcpSignals: (AbortSignal | null | undefined)[] = [];
  let documentLoads = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 120,
    async fetch(request) {
      if (
        /^\/api\/isolated\/[\w-]+\/preview$/.test(new URL(request.url).pathname)
      )
        documentLoads += 1;
      // A local asset can finish after load. Exercise the real runtime's buildReady
      // contract without replacing its player or seek implementation.
      if (new URL(request.url).pathname.endsWith("/scene.json")) {
        sceneRequested.resolve();
        await Bun.sleep(300);
        if (rejectSetup) return new Response("invalid scene JSON");
      }
      return app.fetch(request);
    },
  });
  const mcp = createMcpHttpHandler({
    baseUrl: server.url.origin,
    fetch(url, init) {
      mcpSignals.push(init?.signal);
      return fetch(url, init);
    },
  });
  app.all("/mcp", (c) => mcp(c.req.raw));
  return {
    root,
    project,
    store,
    sceneRequested: sceneRequested.promise,
    mcpSignals,
    baseUrl: server.url.origin,
    documentLoads: () => documentLoads,
    rejectSetup() {
      rejectSetup = true;
    },
    async close() {
      try {
        await api.dispose();
        await store.close();
        await server.stop(true);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  };
}

export async function frameColor(image: Uint8Array, time = 0) {
  const process = Bun.spawn(
    [
      "ffmpeg",
      "-v",
      "error",
      "-threads",
      "1",
      "-i",
      "pipe:0",
      "-ss",
      String(time),
      "-vf",
      "crop=2:2:160:120,format=rgb24",
      "-threads",
      "1",
      "-frames:v",
      "1",
      "-f",
      "rawvideo",
      "pipe:1",
    ],
    { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  );
  process.stdin.write(image);
  process.stdin.end();
  const bytes = new Uint8Array(
    await new Response(process.stdout).arrayBuffer(),
  );
  const error = await new Response(process.stderr).text();
  if ((await process.exited) !== 0) throw new Error(error);
  const [r = 0, g = 0, b = 0] = bytes;
  return r > 230 ? "red" : g > 230 ? "green" : b > 230 ? "blue" : "unknown";
}
