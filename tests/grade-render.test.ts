import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { createHyperframesApi } from "../src/server/hyperframes/api";
import { planDirectExport } from "../src/server/hyperframes/directPlan";
import { createRenderWorkers } from "../src/server/hyperframes/jobs";
import { browserExecutable } from "../src/server/hyperframes/render";
import { createMcpHttpHandler } from "../src/server/mcp/server";
import { createReviewService } from "../src/server/projects/review";
import { createProjectStore } from "../src/server/projects/store";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { createGradeRoutes } from "../src/server/grade/routes";
import { captureFixture } from "./frame-capture-fixture";

const WIDTH = 320;
const HEIGHT = 240;

async function run(args: string[], input?: Uint8Array) {
  const child = Bun.spawn(args, {
    stdin: input ? "pipe" : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (input && child.stdin) {
    child.stdin.write(input);
    child.stdin.end();
  }
  const [bytes, error, code] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(error);
  return new Uint8Array(bytes);
}

/** Decode one frame to RGB with explicit chroma interpolation and rounding for video. */
const pixels = (input: Uint8Array, frame?: number) =>
  run(
    [
      "ffmpeg",
      ...["-v", "error", "-i", "pipe:0", "-vf"],
      frame === undefined
        ? "format=rgb24"
        : `select=eq(n\\,${frame}),scale=flags=accurate_rnd+full_chroma_int,format=rgb24`,
      ...["-frames:v", "1", "-f", "rawvideo", "pipe:1"],
    ],
    input,
  );

/**
 * Mean and largest channel difference, in 8-bit levels, inside the chart's three bands. Where they
 * meet, 4:2:0 chroma straddles a hard edge that browsers and FFmpeg site differently, ungraded too.
 */
function difference(a: Uint8Array, b: Uint8Array) {
  let total = 0;
  let count = 0;
  let largest = 0;
  for (let y = 4; y < HEIGHT - 4; y++) {
    if (Math.abs(y - 120) < 6 || Math.abs(y - 180) < 6) continue;
    for (let x = 4; x < WIDTH - 4; x++)
      for (let channel = 0; channel < 3; channel++) {
        const at = (y * WIDTH + x) * 3 + channel;
        const step = Math.abs(a[at]! - b[at]!);
        total += step;
        count++;
        largest = Math.max(largest, step);
      }
  }
  return { mean: total / count, max: largest };
}

/**
 * A colour chart: a hue sweep over a brightness ramp on top, a grey ramp in the middle and a
 * skin-tone ramp below, smooth enough that 4:2:0 chroma keeps whole-pixel colours.
 */
const chart = `nullsrc=s=${WIDTH}x${HEIGHT}:r=30:d=2,format=gbrp,geq=r='X*255/${WIDTH - 1}':g='if(lt(Y\\,120)\\,Y*255/119\\,X*255/${WIDTH - 1})':b='if(lt(Y\\,120)\\,255-X*255/${WIDTH - 1}\\,if(lt(Y\\,180)\\,X*255/${WIDTH - 1}\\,X*150/${WIDTH - 1}))'`;

/** A look LUT: lifted, cooled shadows and warmed highlights, as a 17-point cube. */
function lookCube() {
  const size = 17;
  const lines = [`LUT_3D_SIZE ${size}`];
  for (let b = 0; b < size; b++)
    for (let g = 0; g < size; g++)
      for (let r = 0; r < size; r++) {
        const [red, green, blue] = [r, g, b].map((v) => v / (size - 1)) as [
          number,
          number,
          number,
        ];
        lines.push(
          [red ** 0.85, green * 0.95 + 0.02, blue * 0.8 + 0.1 * (1 - red)]
            .map((value) => value.toFixed(6))
            .join(" "),
        );
      }
  return `${lines.join("\n")}\n`;
}

test.skipIf(!browserExecutable())(
  "a graded still stops drawing when its parent hides and draws again when shown",
  async () => {
    const { default: puppeteer } = await import("puppeteer-core");
    const browser = await puppeteer.launch({
      executablePath: browserExecutable(),
      headless: true,
      args: ["--no-sandbox", "--mute-audio", "--enable-unsafe-swiftshader"],
    });
    try {
      const page = await browser.newPage();
      const still = encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="grey"/></svg>',
      );
      await page.setContent(`<!doctype html>
<main data-composition-id="main" data-no-timeline data-width="320" data-height="240" data-duration="1">
  <div id="shot"><img src="data:image/svg+xml,${still}" data-color-grading='{"adjust":{"exposure":0.8}}'></div>
</main>`);
      const runtime = new URL(
        "hyperframe.runtime.iife.js",
        import.meta.resolve("@hyperframes/producer"),
      );
      await page.addScriptTag({ path: fileURLToPath(runtime) });
      await page.waitForSelector("[data-hf-color-grading-canvas]", {
        visible: true,
      });
      const paints = await page.$eval("div#shot", (shot) => {
        const { __hf } = window as Window & {
          __hf?: { colorGrading: { redraw(): number } };
        };
        const canvas = shot.querySelector<HTMLCanvasElement>("canvas");
        if (!canvas || !__hf) throw new Error("The grade did not start.");
        const paint = () => [
          __hf.colorGrading.redraw(),
          canvas.style.visibility,
        ];
        const before = paint();
        shot.style.visibility = "hidden";
        const hidden = paint();
        shot.style.visibility = "visible";
        return [before, hidden, paint()];
      });
      expect(paints).toEqual([
        [1, "visible"],
        [0, "hidden"],
        [1, "visible"],
      ]);
    } finally {
      await browser.close();
    }
  },
  15_000,
);

test.skipIf(!browserExecutable())(
  "a graded SVG that names no size draws",
  async () => {
    const { default: puppeteer } = await import("puppeteer-core");
    const browser = await puppeteer.launch({
      executablePath: browserExecutable(),
      headless: true,
      args: ["--no-sandbox", "--mute-audio", "--enable-unsafe-swiftshader"],
    });
    try {
      const page = await browser.newPage();
      const logo = encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9"><rect width="16" height="9" fill="red"/></svg>',
      );
      await page.setContent(`<!doctype html>
<main data-composition-id="main" data-no-timeline data-width="320" data-height="180" data-duration="1">
  <img src="data:image/svg+xml,${logo}" style="width:320px;height:180px" data-color-grading='{"adjust":{"saturation":-1}}'>
</main>`);
      const runtime = new URL(
        "hyperframe.runtime.iife.js",
        import.meta.resolve("@hyperframes/producer"),
      );
      await page.addScriptTag({ path: fileURLToPath(runtime) });
      await page.waitForSelector("[data-hf-color-grading-canvas]", {
        visible: true,
      });
      const [red, green, blue, alpha] = await page.$eval(
        "[data-hf-color-grading-canvas]",
        (canvas) => {
          const context = new OffscreenCanvas(1, 1).getContext("2d")!;
          context.drawImage(canvas as HTMLCanvasElement, -160, -90);
          return [...context.getImageData(0, 0, 1, 1).data];
        },
      );
      expect(alpha).toBe(255);
      expect(red).toBeGreaterThan(20);
      expect([green, blue]).toEqual([red, red]);
    } finally {
      await browser.close();
    }
  },
  15_000,
);

test.skipIf(!Bun.which("ffmpeg"))(
  "a graded logo keeps its transparency in a direct export",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "graded-logo-"));
    const workers = createRenderWorkers({ scratchDir: `${root}-scratch` });
    try {
      await run([
        ...["ffmpeg", "-v", "error", "-f", "lavfi", "-i"],
        "color=white@0.5:s=320x240,format=rgba",
        ...["-frames:v", "1", join(root, "logo.png")],
      ]);
      await writeFile(
        join(root, "index.html"),
        `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;width:100%;height:100%;background:#000}main{position:relative;width:100%;height:100%;overflow:hidden}</style></head><body><main data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="1">
<img id="logo" class="clip" src="logo.png" data-color-grading='{"adjust":{"saturation":-1}}' style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain" data-start="0" data-duration="1" data-track-index="0">
</main></body></html>`,
      );
      const outputPath = join(root, "out.mp4");
      const state = workers.start(
        {
          project: { id: "logo", dir: root },
          outputPath,
          format: "mp4",
          fps: { num: 30, den: 1 },
          quality: "high",
          jobId: "logo",
        },
        { filename: "out.mp4", directory: root, range: null },
      );
      const deadline = Date.now() + 30_000;
      while (state.status === "rendering" && Date.now() < deadline)
        await Bun.sleep(25);
      expect(state.error).toBeUndefined();
      expect(state.renderer).toBe("direct");
      const frame = await pixels(await Bun.file(outputPath).bytes(), 15);
      expect(frame[(120 * WIDTH + 160) * 3]).toBeWithin(124, 132);
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
      await rm(`${root}-scratch`, { recursive: true, force: true });
    }
  },
  40_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a saved frame of a graded 10-bit HEVC clip matches its export",
  async () => {
    const { baseUrl, project, close } = await captureFixture();
    try {
      await run([
        "ffmpeg",
        ...["-v", "error", "-nostdin", "-f", "lavfi", "-i", chart],
        "-vf",
        "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p10le,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv",
        ...["-c:v", "libx265", "-preset", "ultrafast", "-crf", "4"],
        ...["-x265-params", "log-level=error:pools=2", "-tag:v", "hvc1"],
        join(project.path, "phone.mp4"),
      ]);
      await writeFile(
        join(project.path, "index.html"),
        `<!doctype html><html><head><style>html,body{margin:0;background:#000}</style></head><body><main data-composition-id="main" data-width="${WIDTH}" data-height="${HEIGHT}" data-fps="30" data-duration="2">
<video id="phone" muted src="phone.mp4" data-color-grading='{"adjust":{"exposure":0.3}}' style="position:absolute;inset:0;width:100%;height:100%" data-start="0" data-duration="2" data-track-index="0"></video>
</main></body></html>`,
      );
      const post = async (route: string, body: object) => {
        const reply = await fetch(
          `${baseUrl}/api/projects/${project.id}/${route}`,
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
        .parse(await post("still", { frame: 15 }));
      const { jobId } = z.object({ jobId: z.string() }).parse(
        await post("export", {
          range: { start: 0, end: 30 },
          quality: "high",
          directory: project.path,
          filename: "phone-graded.mp4",
        }),
      );
      const progress = await fetch(`${baseUrl}/api/render/${jobId}/progress`);
      expect(await progress.text()).toContain('"status":"complete"');
      const drawn = difference(
        await pixels(await readFile(still.path)),
        await pixels(
          await readFile(join(project.path, "phone-graded.mp4")),
          15,
        ),
      );
      expect(drawn.mean).toBeLessThan(2);
      expect(drawn.max).toBeLessThan(20);
    } finally {
      await close();
    }
  },
  90_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "an adjustment layer's grade keeps clips' own canvases, and the filters, masks and gradients they share from outside them",
  async () => {
    const { baseUrl, project, close } = await captureFixture();
    try {
      const clip = (id: string, track: number, style: string) =>
        `id="${id}" class="clip" style="position:absolute;top:0;width:80px;height:80px;${style}" data-start="0" data-duration="2" data-track-index="${track}"`;
      await writeFile(
        join(project.path, "index.html"),
        `<!doctype html><html><head><style>html,body{margin:0;background:#000}</style></head><body><main data-composition-id="main" data-width="${WIDTH}" data-height="${HEIGHT}" data-fps="30" data-duration="2">
<svg width="0" height="0" style="position:absolute"><defs>
<filter id="tint" x="0" y="0" width="1" height="1"><feFlood flood-color="#00ff00"/></filter>
<mask id="half"><rect width="40" height="80" fill="#fff"/></mask>
<linearGradient id="fade"><stop stop-color="#0000ff"/></linearGradient>
</defs></svg>
<div ${clip("tinted", 0, "left:0;background:#f00;filter:url(#tint)")}></div>
<div ${clip("masked", 1, "left:100px;background:#f00;mask:url(#half)")}></div>
<svg ${clip("filled", 2, "left:200px")}><rect width="80" height="80" fill="url(#fade)"/></svg>
<div ${clip("drawn", 3, "left:100px;top:100px")}><canvas width="80" height="80"></canvas></div>
<script>const canvas = document.querySelector("canvas").getContext("2d"); canvas.fillStyle = "#00ff00"; canvas.fillRect(0, 0, 80, 80);</script>
<div ${clip("shaded", 4, "left:200px;top:100px")}><canvas id="shader" width="80" height="80"></canvas></div>
<script>const gl = document.querySelector("#shader").getContext("webgl"); addEventListener("hf-seek", () => { gl.clearColor(0, 0, 1, 1); gl.clear(gl.COLOR_BUFFER_BIT); });</script>
<div id="look" class="clip" data-cutroom-adjustment data-color-grading='{"adjust":{"exposure":0.01}}' data-start="1" data-duration="1" data-track-index="5"></div>
</main></body></html>`,
      );
      const colours = async (seconds: number) => {
        const image = await fetch(
          `${baseUrl}/api/projects/${project.id}/thumbnail/index.html?t=${seconds}&format=png&output=source`,
        );
        expect(image.ok).toBe(true);
        const picture = await pixels(new Uint8Array(await image.arrayBuffer()));
        return [
          [40, 40],
          [120, 40],
          [160, 40],
          [240, 40],
          [110, 110],
          [170, 170],
          [240, 140],
        ].map(([x = 0, y = 0]) => {
          const at = (y * WIDTH + x) * 3;
          return ["red", "green", "blue"].filter(
            (_, channel) => picture[at + channel]! > 128,
          );
        });
      };
      const shared = [
        ["green"],
        ["red"],
        [],
        ["blue"],
        ["green"],
        ["green"],
        ["blue"],
      ];
      // The first picture of a new page is under the grade.
      expect(await colours(1.5)).toEqual(shared);
      expect(await colours(0.5)).toEqual(shared);
    } finally {
      await close();
    }
  },
  60_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a saved frame waits for a scene that builds itself after the page is ready, with and without a grade",
  async () => {
    const { baseUrl, project, close } = await captureFixture();
    try {
      const scene = (
        graded: boolean,
      ) => `<!doctype html><html><head><style>html,body{margin:0;background:#000}</style><script src="https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js"></script></head><body><main data-composition-id="main" data-no-timeline data-width="${WIDTH}" data-height="${HEIGHT}" data-fps="30" data-duration="2">
<div data-composition-id="late" data-width="${WIDTH}" data-height="${HEIGHT}" data-start="0" data-duration="2" data-track-index="0" style="position:absolute;inset:0"><div id="box" style="position:absolute;width:80px;height:80px"></div></div>
<script>setTimeout(() => {
  window.__timelines = window.__timelines || {};
  const timeline = gsap.timeline({ paused: true });
  timeline.fromTo("#box", { backgroundColor: "#ff0000" }, { backgroundColor: "#00ff00", duration: 0.5 });
  timeline.set({}, {}, 2);
  window.__timelines["late"] = timeline;
}, 1000);</script>
${graded ? `<div class="clip" data-cutroom-adjustment data-color-grading='{"adjust":{"exposure":0.01}}' data-start="0" data-duration="2" data-track-index="1"></div>` : ""}
</main></body></html>`;
      for (const graded of [false, true]) {
        await writeFile(join(project.path, "index.html"), scene(graded));
        const image = await fetch(
          `${baseUrl}/api/projects/${project.id}/thumbnail/index.html?t=1&format=png&output=source`,
        );
        expect(image.status).toBe(200);
        const picture = await pixels(new Uint8Array(await image.arrayBuffer()));
        const at = (40 * WIDTH + 40) * 3;
        expect(
          [...picture.subarray(at, at + 3)].map((level) => level > 128),
        ).toEqual([false, true, false]);
      }
    } finally {
      await close();
    }
  },
  60_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a grade set over MCP draws the same picture in the preview and the direct export, and its baked LUT draws it again",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-grade-"));
    const store = await createProjectStore({ dataDir: root });
    const review = createReviewService(store);
    const api = createHyperframesApi(store, review);
    const app = new Hono()
      .route("/api", api)
      .route("/api/cutroom", createTimelineRoutes(store, review))
      .route("/api/cutroom", createGradeRoutes(store, review));
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 120,
      async fetch(request) {
        if (new URL(request.url).pathname.endsWith("/chart-grade.cube"))
          await Bun.sleep(750);
        return app.fetch(request);
      },
    });
    const mcp = createMcpHttpHandler({ baseUrl: server.url.origin });
    app.all("/mcp", (c) => mcp(c.req.raw));
    const client = new Client({ name: "grade-test", version: "1" });
    try {
      const project = await store.create({
        name: "Grade",
        width: WIDTH,
        height: HEIGHT,
        duration: 2,
      });
      await run([
        "ffmpeg",
        ...["-v", "error", "-nostdin", "-f", "lavfi", "-i", chart],
        "-vf",
        "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv",
        ...["-c:v", "libx264", "-preset", "medium", "-crf", "4"],
        join(project.path, "chart.mp4"),
      ]);
      // The LUT starts outside the project, as one downloaded or made in another editor would.
      await writeFile(join(root, "Cool Shadows.cube"), lookCube());
      await writeFile(
        join(project.path, "index.html"),
        `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;width:100%;height:100%;background:#000}main{position:relative;width:100%;height:100%;overflow:hidden}</style></head><body><main data-composition-id="main" data-width="${WIDTH}" data-height="${HEIGHT}" data-fps="30" data-duration="2">
<video id="chart" muted src="chart.mp4" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain" data-start="0" data-duration="2" data-track-index="0"></video>
</main></body></html>`,
      );
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${server.url.origin}/mcp`)),
      );
      const call = async (name: string, args: Record<string, unknown>) => {
        const result = CallToolResultSchema.parse(
          await client.callTool({
            name,
            arguments: { projectId: project.id, ...args },
          }),
        );
        if (result.isError) throw new Error(JSON.stringify(result.content));
        return result;
      };
      const resultOf = <T extends z.ZodType>(
        schema: T,
        result: Awaited<ReturnType<typeof call>>,
      ): z.infer<T> =>
        schema.parse(
          z.object({ result: z.unknown() }).parse(result.structuredContent)
            .result,
        );
      const lut = resultOf(
        z.object({ path: z.string() }),
        await call("lut_import", { path: join(root, "Cool Shadows.cube") }),
      );
      expect(lut.path).toBe("luts/cool-shadows.cube");
      const edit = async (commands: unknown[]) => {
        const { revision } = resultOf(
          z.object({ revision: z.string() }),
          await call("timeline_read", {}),
        );
        await call("timeline_edit", { expectedRevision: revision, commands });
      };
      const view = async () => {
        // Use the same source capture as timeline_view, with a lossless image for the comparison.
        const image = await fetch(
          `${server.url.origin}/api/projects/${project.id}/thumbnail/index.html?t=0.5&format=png&output=source`,
        );
        expect(image.ok).toBe(true);
        expect(image.headers.get("content-type")).toContain("image/png");
        return pixels(new Uint8Array(await image.arrayBuffer()));
      };
      const ungraded = await view();

      await edit([
        {
          type: "setClip",
          clipId: "chart",
          grade: {
            lut: { src: lut.path, intensity: 0.8 },
            adjust: { exposure: 0.25, contrast: 0.2, temperature: 0.3 },
            curves: {
              master: [
                [0, 0],
                [0.25, 0.2],
                [0.75, 0.82],
                [1, 1],
              ],
              red: [
                [0, 0],
                [0.5, 0.55],
                [1, 1],
              ],
            },
          },
        },
      ]);
      const source = await readFile(join(project.path, "index.html"), "utf8");
      expect(planDirectExport(source, { num: 30, den: 1 }, null)).toMatchObject(
        { segments: [{ kind: "source", src: "chart.mp4" }] },
      );
      const graded = await view();
      // The grade moves the picture a long way; the checks below are far tighter.
      expect(difference(graded, ungraded).mean).toBeGreaterThan(15);

      const render = async (filename: string) => {
        const exported = z.object({ jobId: z.string() }).parse(
          await (
            await fetch(
              `${server.url.origin}/api/projects/${project.id}/export`,
              {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  range: { start: 0, end: 60 },
                  quality: "high",
                  directory: project.path,
                  filename,
                }),
              },
            )
          ).json(),
        );
        const progress = await fetch(
          `${server.url.origin}/api/render/${exported.jobId}/progress`,
        );
        expect(await progress.text()).toContain('"status":"complete"');
        return pixels(await Bun.file(join(project.path, filename)).bytes(), 15);
      };
      // FFmpeg's LUT against the browser's shader, through two 4:2:0 encodes.
      const drawn = difference(graded, await render("graded.mp4"));
      expect(drawn.mean).toBeLessThan(2);
      expect(drawn.max).toBeLessThan(20);

      // The whole grade, baked into a project LUT, is the same look as a LUT alone.
      const saved = resultOf(
        z.object({ path: z.string(), size: z.number() }),
        await call("grade_save_lut", { clipId: "chart", size: 65 }),
      );
      expect(saved).toMatchObject({ path: "luts/chart-grade.cube", size: 65 });
      await edit([
        { type: "setClip", clipId: "chart", grade: null },
        {
          type: "setClip",
          clipId: "chart",
          grade: { lut: { src: saved.path } },
        },
      ]);
      const again = difference(graded, await view());
      expect(again.mean).toBeLessThan(1);
      expect(again.max).toBeLessThan(12);
      await edit([
        {
          type: "setLook",
          grade: {
            details: {
              vignette: 0.83,
              vignetteMidpoint: 0.26,
              vignetteFeather: 0.4,
              vignetteRoundness: -0.65,
            },
          },
        },
      ]);
      const vignette = await view();
      expect(difference(vignette, graded).mean).toBeGreaterThan(15);
      expect(
        planDirectExport(
          await readFile(join(project.path, "index.html"), "utf8"),
          { num: 30, den: 1 },
          null,
        ),
      ).toMatchObject({
        segments: [{ kind: "source", vignette: { vignette: 0.83 } }],
      });
      const edges = difference(vignette, await render("vignette.mp4"));
      expect(edges.mean).toBeLessThan(2);
      expect(edges.max).toBeLessThan(20);
    } finally {
      await client.close();
      await api.dispose();
      await store.close();
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  },
  240_000,
);
