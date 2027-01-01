import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { createHyperframesApi } from "../src/server/hyperframes/api";
import {
  LIBRARY_SCRIPTS,
  planDirectExport,
} from "../src/server/hyperframes/directPlan";
import { browserExecutable } from "../src/server/hyperframes/render";
import { createMcpHttpHandler } from "../src/server/mcp/server";
import { createLayerTextRoutes } from "../src/server/projects/layerText";
import { createReviewService } from "../src/server/projects/review";
import { createProjectStore } from "../src/server/projects/store";
import { createTimelineRoutes } from "../src/server/timeline/routes";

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

/** One frame of an image or a video as RGB bytes, row by row. */
const pixels = (input: Uint8Array, frame?: number) =>
  run(
    [
      "ffmpeg",
      "-v",
      "error",
      "-i",
      "pipe:0",
      "-vf",
      `${frame === undefined ? "" : `select=eq(n\\,${frame}),`}format=rgb24`,
      "-frames:v",
      "1",
      "-f",
      "rawvideo",
      "pipe:1",
    ],
    input,
  );
const at = (frame: Uint8Array, x: number, y: number) =>
  Array.from(frame.subarray((y * WIDTH + x) * 3, (y * WIDTH + x) * 3 + 3));

/** A project edited over MCP and drawn both ways: a new one's page, or one with `body` in it. */
async function open(name: string, page?: { css: string; body: string }) {
  const root = await mkdtemp(join(tmpdir(), "cutroom-style-"));
  const store = await createProjectStore({ dataDir: root });
  const review = createReviewService(store);
  const api = createHyperframesApi(store, review);
  const app = new Hono()
    .route("/api", api)
    .route("/api/cutroom", createLayerTextRoutes(store, review))
    .route("/api/cutroom", createTimelineRoutes(store, review));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 120,
    fetch: (request) => app.fetch(request),
  });
  const mcp = createMcpHttpHandler({ baseUrl: server.url.origin });
  app.all("/mcp", (c) => mcp(c.req.raw));
  const client = new Client({ name: "style-test", version: "1" });
  const project = await store.create({
    name,
    width: WIDTH,
    height: HEIGHT,
    duration: 4,
  });
  // A wide shot, twice as wide as it is tall: green on the left half, magenta on the right.
  await run([
    "ffmpeg",
    "-v",
    "error",
    "-nostdin",
    "-f",
    "lavfi",
    "-i",
    `color=c=green:s=320x160:r=30:d=4`,
    "-f",
    "lavfi",
    "-i",
    `color=c=magenta:s=320x160:r=30:d=4`,
    "-filter_complex",
    "[0][1]hstack",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-pix_fmt",
    "yuv420p",
    join(project.path, "wide.mp4"),
  ]);
  const index = join(project.path, "index.html");
  if (page)
    await writeFile(
      index,
      `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;width:100%;height:100%;background:#000}main{position:relative;width:100%;height:100%;overflow:hidden}${page.css}</style></head><body><main data-composition-id="main" data-width="${WIDTH}" data-height="${HEIGHT}" data-fps="30" data-duration="4">
${page.body}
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
  return {
    call,
    source: () => readFile(index, "utf8"),
    path: project.path,
    edit: async (
      commands: Record<string, unknown>[],
      composition = "index.html",
    ) => {
      const { revision } = z
        .object({ result: z.object({ revision: z.string() }) })
        .parse(
          (await call("timeline_read", { composition })).structuredContent,
        ).result;
      await call("timeline_edit", {
        composition,
        expectedRevision: revision,
        commands,
      });
    },
    /** The preview's `frames`, once the export has drawn the same ones. */
    drawnTheSame: async (frames: number[]) => {
      const viewed = await call("timeline_view", { frames });
      const preview = await Promise.all(
        viewed.content
          .flatMap((item) => (item.type === "image" ? [item.data] : []))
          .map((data) => pixels(Buffer.from(data, "base64"))),
      );
      const exported = z.object({ jobId: z.string() }).parse(
        await (
          await fetch(
            `${server.url.origin}/api/projects/${project.id}/export`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                range: { start: 0, end: 120 },
                quality: "high",
                directory: project.path,
                filename: "styles.mp4",
              }),
            },
          )
        ).json(),
      );
      const progress = await fetch(
        `${server.url.origin}/api/render/${exported.jobId}/progress`,
      );
      expect(await progress.text()).toContain('"status":"complete"');
      const video = await Bun.file(join(project.path, "styles.mp4")).bytes();
      for (const [index, frame] of frames.entries()) {
        const shown = await pixels(video, frame);
        let total = 0;
        for (let byte = 0; byte < shown.length; byte++)
          total += Math.abs(shown[byte]! - preview[index]![byte]!);
        // Encoding softens edges; a missing style would move whole regions.
        expect(total / shown.length).toBeLessThan(4);
      }
      return preview;
    },
    close: async () => {
      await client.close();
      await api.dispose();
      await store.close();
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    },
  };
}
const WIDE = `<video id="wide" muted src="wide.mp4" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain" data-start="0" data-duration="4" data-track-index="0"></video>`;

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "styles set over MCP draw the same frames in the preview and in an export, captured and direct",
  async () => {
    const project = await open("Styles", {
      css: `#headline{position:absolute;left:0;top:60px;width:${WIDTH}px;margin:0;font:400 24px sans-serif;color:#888}#badge{position:absolute;left:60px;top:60px;width:40px;height:40px;background:#444}`,
      body: `${WIDE}
<h1 id="headline" class="clip" data-start="0" data-duration="1" data-track-index="1">Launch</h1>
<div id="badge" class="clip" data-start="1" data-duration="1" data-track-index="2"></div>`,
    });
    try {
      await project.edit([
        { type: "setClip", clipId: "wide", style: { objectFit: "cover" } },
        {
          type: "setClip",
          clipId: "headline",
          style: {
            fontSize: 64,
            fontWeight: 900,
            color: "#ffcc00",
            textAlign: "center",
            textTransform: "uppercase",
            letterSpacing: 0.05,
            lineHeight: 1,
          },
        },
        {
          type: "setClip",
          clipId: "badge",
          style: {
            width: 200,
            height: 100,
            borderRadius: 50,
            fill: { from: "#ff0000", to: "#0000ff", angle: 90 },
            shadow: { x: 0, y: 20, blur: 0, color: "#ffffff" },
          },
        },
      ]);
      const source = await project.source();
      expect(source).toContain(
        `style="position:absolute; inset:0; width:100%; height:100%; object-fit: cover"`,
      );
      // FFmpeg draws the shot alone straight from its source, with the fit the agent set.
      expect(planDirectExport(source, { num: 30, den: 1 }, null)).toMatchObject(
        {
          segments: [
            {
              kind: "capture",
              start: 0,
              end: 30,
              reason: expect.stringContaining("headline"),
            },
            {
              kind: "capture",
              start: 30,
              end: 60,
              reason: expect.stringContaining("badge"),
            },
            { kind: "source", start: 60, end: 120, src: "wide.mp4" },
          ],
        },
      );

      // Frame 15 shows the headline over the shot, 45 the badge, 90 the shot alone.
      const preview = await project.drawnTheSame([15, 45, 90]);
      const [headline, badge, shot] = preview as [
        Uint8Array,
        Uint8Array,
        Uint8Array,
      ];
      // Cover fills the frame: no bars above or below, and the halves meet in the middle.
      for (const frame of preview) {
        expect(at(frame, 80, 4)[1]).toBeGreaterThan(80);
        expect(at(frame, 240, 236)[0]).toBeGreaterThan(160);
      }
      // The headline is yellow capitals somewhere on its line, and nothing grey is left of it.
      const line = Array.from({ length: WIDTH }, (_, x) =>
        at(headline, x, 100),
      );
      expect(line.some(([r, g, b]) => r! > 200 && g! > 160 && b! < 80)).toBe(
        true,
      );
      // The badge is 200 px wide from x = 60, red to blue, with a white shadow 20 px below.
      expect(at(badge, 75, 110)[0]).toBeGreaterThan(160);
      expect(at(badge, 245, 110)[2]).toBeGreaterThan(160);
      expect(Math.min(...at(badge, 160, 165))).toBeGreaterThan(200);
      expect(at(shot, 160, 110)).not.toEqual(at(badge, 160, 110));
    } finally {
      await project.close();
    }
  },
  180_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "strokes, borders, italic and separate corners export as the preview draws them",
  async () => {
    const project = await open("Lines", {
      css: `#card{position:absolute;inset:0}#card p{position:absolute;left:0;top:70px;width:100%;margin:0;text-align:center;font:900 80px sans-serif;color:#fff}#badge{position:absolute;box-sizing:border-box;left:60px;top:60px;width:200px;height:120px;background:#444;border:4px dashed #0f0}`,
      body: `<video id="framed" muted src="wide.mp4" style="position:absolute;left:40px;top:40px;width:240px;height:160px;object-fit:cover" data-start="1" data-duration="1" data-track-index="0"></video>
<div id="badge" class="clip" data-start="2" data-duration="1" data-track-index="0"></div>
<div id="card" class="clip" data-start="3" data-duration="1" data-track-index="0"><p>HI</p></div>`,
    });
    try {
      await project.edit([
        {
          type: "setClip",
          clipId: "framed",
          style: {
            border: { color: "#ffffff", width: 12 },
            borderRadius: [60, 0, 60, 0],
          },
        },
        {
          type: "setClip",
          clipId: "badge",
          style: {
            border: { color: "#ffcc00", width: 10 },
            borderRadius: [0, 50, 0, 50],
          },
        },
      ]);
      const { version, parts } = z
        .object({
          result: z.object({
            version: z.string(),
            parts: z.array(z.object({ id: z.string() })),
          }),
        })
        .parse(
          (await project.call("layer_text_list", { clipId: "card" }))
            .structuredContent,
        ).result;
      await project.call("layer_text_update", {
        clipId: "card",
        layerId: parts[0]!.id,
        expectedVersion: version,
        style: { italic: true, stroke: { color: "#ff0000", width: 6 } },
      });

      const [framed, badge, card] = (await project.drawnTheSame([
        45, 75, 105,
      ])) as [Uint8Array, Uint8Array, Uint8Array];
      const count = (
        frame: Uint8Array,
        matches: (r: number, g: number, b: number) => boolean,
      ) => {
        let total = 0;
        for (let byte = 0; byte < frame.length; byte += 3)
          if (matches(frame[byte]!, frame[byte + 1]!, frame[byte + 2]!))
            total += 1;
        return total;
      };
      // The video's white line follows its round and its square corners.
      expect(Math.min(...at(framed, 160, 46))).toBeGreaterThan(230);
      expect(Math.min(...at(framed, 275, 45))).toBeGreaterThan(230);
      expect(Math.max(...at(framed, 44, 44))).toBeLessThan(20);
      expect(Math.min(...at(framed, 160, 60))).toBeLessThan(60);
      // The badge's own dashes are gone under the new line.
      expect(count(badge, (r, g, b) => g > 200 && r < 80 && b < 80)).toBe(0);
      expect(at(badge, 160, 64)[0]).toBeGreaterThan(230);
      expect(Math.max(...at(badge, 256, 64))).toBeLessThan(20);
      // Red all round the white letters, which keep their own shape.
      expect(
        count(card, (r, g, b) => r > 200 && g < 60 && b < 60),
      ).toBeGreaterThan(1_500);
      expect(count(card, (r, g, b) => Math.min(r, g, b) > 230)).toBeGreaterThan(
        1_500,
      );
    } finally {
      await project.close();
    }
  },
  180_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a scene clip's corner radius rounds the scene, in the preview and the export",
  async () => {
    const project = await open("Round scene");
    try {
      await mkdir(join(project.path, "compositions"), { recursive: true });
      await writeFile(
        join(project.path, "compositions/card.html"),
        `<template><div data-composition-id="card" data-width="${WIDTH}" data-height="${HEIGHT}" data-duration="4"><div style="position:absolute;inset:0;background:#fff"></div></div></template>`,
      );
      await project.edit([
        {
          type: "insert",
          track: 0,
          at: 0,
          clip: {
            kind: "composition",
            id: "round",
            src: "compositions/card.html",
            duration: 60,
          },
        },
        {
          type: "insert",
          track: 0,
          at: 60,
          clip: {
            kind: "composition",
            id: "one-corner",
            src: "compositions/card.html",
            duration: 60,
          },
        },
        {
          type: "setClip",
          clipId: "round",
          style: { borderRadius: 80 },
        },
        {
          type: "setClip",
          clipId: "one-corner",
          style: { borderRadius: [0, 0, 0, 80] },
        },
      ]);
      const [round, oneCorner] = (await project.drawnTheSame([30, 90])) as [
        Uint8Array,
        Uint8Array,
      ];
      const corners = (frame: Uint8Array) =>
        [
          [4, 4],
          [WIDTH - 5, 4],
          [WIDTH - 5, HEIGHT - 5],
          [4, HEIGHT - 5],
        ].map(([x, y]) => at(frame, x!, y!)[0]! > 128);
      expect(corners(round)).toEqual([false, false, false, false]);
      expect(corners(oneCorner)).toEqual([true, true, true, false]);
      expect(at(round, WIDTH / 2, HEIGHT / 2)).toEqual([255, 255, 255]);
    } finally {
      await project.close();
    }
  },
  60_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "an italic title with separate plate corners keeps its own export layer, drawn as the preview draws it",
  async () => {
    const project = await open("Plate");
    try {
      await project.edit([
        {
          type: "insert",
          track: 0,
          at: 0,
          clip: { kind: "video", id: "wide", src: "wide.mp4", duration: 120 },
        },
        { type: "setClip", clipId: "wide", style: { objectFit: "cover" } },
        {
          type: "insert",
          track: 2,
          at: 0,
          clip: {
            kind: "title",
            text: "III",
            duration: 60,
            title: {
              position: "center",
              size: 80,
              italic: true,
              plate: "#0000ffff",
              radius: [40, 0, 40, 0],
              in: { preset: "none" },
              out: { preset: "none" },
            },
          },
        },
      ]);
      const planned = planDirectExport(
        await project.source(),
        { num: 30, den: 1 },
        null,
        LIBRARY_SCRIPTS,
      );
      expect(planned).toMatchObject({
        segments: [{ overlays: [expect.any(String)] }, { kind: "source" }],
      });
      expect(planned).not.toHaveProperty("captures");
      const [title] = (await project.drawnTheSame([15])) as [Uint8Array];
      // The title's plate is square at its top right and round at its top left.
      const blue = (x: number, y: number) => {
        const [r, g, b] = at(title, x, y);
        return b! > 200 && r! < 60 && g! < 60;
      };
      const plate = Array.from({ length: WIDTH * HEIGHT }, (_, i) => i).filter(
        (i) => blue(i % WIDTH, Math.floor(i / WIDTH)),
      );
      const top = Math.floor(plate[0]! / WIDTH);
      const columns = plate.map((i) => i % WIDTH);
      expect(blue(Math.max(...columns) - 2, top + 2)).toBe(true);
      expect(blue(Math.min(...columns) + 2, top + 2)).toBe(false);
      // Its letters lean right: the first white pixel of a low row is left of a high row's.
      const lean = [100, 140].map((y) =>
        Array.from({ length: WIDTH }, (_, x) => at(title, x, y)).findIndex(
          (pixel) => Math.min(...pixel) > 200,
        ),
      );
      expect(lean[0]! - lean[1]!).toBeGreaterThan(4);
    } finally {
      await project.close();
    }
  },
  180_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "linear, radial and conic gradients of several colours export as the preview draws them",
  async () => {
    const box = "position:absolute;left:60px;top:20px;width:200px;height:200px";
    const project = await open("Gradients", {
      css: `#line,#rings,#card .dial{${box}}#card{position:absolute;inset:0}`,
      body: `<div id="line" class="clip" data-start="0" data-duration="1" data-track-index="0"></div>
<div id="rings" class="clip" data-start="1" data-duration="1" data-track-index="0"></div>
<div id="card" class="clip" data-start="2" data-duration="2" data-track-index="0"><div class="dial"></div></div>`,
    });
    const red = { color: "#ff0000", position: 0 };
    const green = { color: "#00ff00", position: 25 };
    const blue = { color: "#0000ff", position: 100 };
    try {
      await project.edit([
        {
          type: "setClip",
          clipId: "line",
          style: {
            fill: { type: "linear", angle: 90, stops: [red, green, blue] },
          },
        },
        {
          type: "setClip",
          clipId: "rings",
          style: {
            fill: {
              type: "radial",
              shape: "circle",
              size: "closest-side",
              stops: [red, green, blue],
            },
          },
        },
      ]);
      const { version, parts } = z
        .object({
          result: z.object({
            version: z.string(),
            parts: z.array(z.object({ id: z.string() })),
          }),
        })
        .parse(
          (await project.call("layer_text_list", { clipId: "card" }))
            .structuredContent,
        ).result;
      await project.call("layer_text_update", {
        clipId: "card",
        layerId: parts[0]!.id,
        expectedVersion: version,
        style: { fill: { type: "conic", stops: [red, green, blue] } },
      });
      const [line, rings, dial] = (await project.drawnTheSame([
        15, 45, 90,
      ])) as [Uint8Array, Uint8Array, Uint8Array];
      const strongest = (frame: Uint8Array, x: number, y: number) => {
        const pixel = at(frame, x, y);
        return ["red", "green", "blue"][pixel.indexOf(Math.max(...pixel))];
      };
      expect([64, 110, 256].map((x) => strongest(line, x, 120))).toEqual([
        "red",
        "green",
        "blue",
      ]);
      expect([160, 185, 256].map((x) => strongest(rings, x, 120))).toEqual([
        "red",
        "green",
        "blue",
      ]);
      // Clockwise from the top: just past it, a quarter round, and just before it again.
      expect(
        (
          [
            [165, 30],
            [250, 120],
            [155, 30],
          ] as const
        ).map(([x, y]) => strongest(dial, x, y)),
      ).toEqual(["red", "green", "blue"]);
    } finally {
      await project.close();
    }
  },
  180_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "an image fill covers, fits and tiles a box alike in the preview and the export, in a scene too",
  async () => {
    const project = await open("Image fills", {
      css: `#cover,#contain{position:absolute;left:60px;top:70px;width:200px;height:100px}`,
      body: `<div id="cover" class="clip" data-start="0" data-duration="1" data-track-index="0"></div>
<div id="contain" class="clip" data-start="1" data-duration="1" data-track-index="0"></div>
<div id="scene" class="clip" data-composition-id="card" data-composition-src="compositions/card.html" data-start="2" data-duration="2" data-track-index="0" data-width="${WIDTH}" data-height="${HEIGHT}"></div>`,
    });
    try {
      // 40 pixels square: red on the left half, blue on the right.
      await run([
        "ffmpeg",
        "-v",
        "error",
        "-nostdin",
        "-f",
        "lavfi",
        "-i",
        "color=c=red:s=20x40",
        "-f",
        "lavfi",
        "-i",
        "color=c=blue:s=20x40",
        "-filter_complex",
        "[0][1]hstack",
        "-frames:v",
        "1",
        join(project.path, "assets/two (1).png"),
      ]);
      await mkdir(join(project.path, "compositions"), { recursive: true });
      await writeFile(
        join(project.path, "compositions/card.html"),
        `<template id="card-template"><div data-composition-id="card" data-width="${WIDTH}" data-height="${HEIGHT}" data-duration="2"><style>[data-composition-id="card"] #tile{position:absolute;left:60px;top:70px;width:200px;height:100px}</style><div id="tile" class="clip" data-start="0" data-duration="2" data-track-index="0"></div></div></template>`,
      );
      const src = "assets/two (1).png";
      await project.edit([
        { type: "setClip", clipId: "cover", style: { fill: { src } } },
        {
          type: "setClip",
          clipId: "contain",
          style: { fill: { src, fit: "contain", x: 100 } },
        },
      ]);
      await project.edit(
        [
          {
            type: "setClip",
            clipId: "tile",
            style: {
              fill: { src: `../${src}`, fit: "none", x: 0, y: 0, repeat: true },
            },
          },
        ],
        "compositions/card.html",
      );
      const [cover, contain, tile] = (await project.drawnTheSame([
        15, 45, 90,
      ])) as [Uint8Array, Uint8Array, Uint8Array];
      const colours = (frame: Uint8Array, places: number[]) =>
        places.map((x) => {
          const [red, , blue] = at(frame, x, 120);
          return red! > 180 ? "red" : blue! > 180 ? "blue" : "none";
        });
      expect(colours(cover, [70, 150, 170, 250])).toEqual([
        "red",
        "red",
        "blue",
        "blue",
      ]);
      expect(colours(contain, [70, 150, 170, 250])).toEqual([
        "none",
        "none",
        "red",
        "blue",
      ]);
      expect(colours(tile, [70, 90, 110, 130])).toEqual([
        "red",
        "blue",
        "red",
        "blue",
      ]);
    } finally {
      await project.close();
    }
  },
  180_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a blurred still's soft edge mixes its own colour with the picture beneath in an export",
  async () => {
    const project = await open("Blurred still");
    try {
      // FFmpeg draws an SVG from the PNG the browser makes of it.
      for (const [name, colour] of [
        ["white", "#ffffff"],
        ["green", "#00c800"],
      ] as const)
        await writeFile(
          join(project.path, `${name}.svg`),
          `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}"><rect width="100%" height="100%" fill="${colour}"/></svg>`,
        );
      await project.edit([
        ...["white", "green"].map((id, index) => ({
          type: "insert",
          track: index * 2,
          at: 0,
          clip: { kind: "image", id, src: `${id}.svg`, duration: 120 },
        })),
        {
          type: "setClip",
          clipId: "green",
          scaleX: 0.5,
          scaleY: 0.5,
          style: { blur: 20 },
        },
      ]);
      expect(
        planDirectExport(
          await project.source(),
          { num: 30, den: 1 },
          null,
          LIBRARY_SCRIPTS,
        ),
      ).not.toHaveProperty("reason");
      const [preview] = await project.drawnTheSame([30]);
      const exported = await pixels(
        await Bun.file(join(project.path, "styles.mp4")).bytes(),
        30,
      );
      // The still's left edge is a quarter of the way across, half green and half white.
      for (const frame of [preview!, exported]) {
        const [red, green] = at(frame, WIDTH / 4, HEIGHT / 2);
        expect(Math.abs(red! - 127)).toBeLessThan(15);
        expect(Math.abs(green! - 228)).toBeLessThan(15);
      }
    } finally {
      await project.close();
    }
  },
  60_000,
);
